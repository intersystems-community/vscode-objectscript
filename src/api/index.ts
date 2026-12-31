import axios from "axios";
import * as httpsModule from "https";
import * as vscode from "vscode";
import * as semver from "semver";
import {
  ConnSpec,
  resolvedConnSpecs,
  config,
  extensionContext,
  workspaceState,
  panel,
  ensureConnection,
  schemas,
  inactiveServerIds,
} from "../extension";
import { currentWorkspaceFolder, outputChannel, outputConsole, stringifyError } from "../utils";

const DEFAULT_API_VERSION = 1;
const DEFAULT_SERVER_VERSION = "2016.2.0";
import * as Atelier from "./atelier";
import { isfsConfig } from "../utils/FileProviderUtil";
import { Authorization, BasicAuthorization, IJSONServerSpec } from "@intersystems-community/intersystems-servermanager";

// Map of the authRequest promises for each `username@http(s)://host:port/pathPrefix` target to avoid concurrency issues
const authRequestMap = new Map<string, Promise<any>>();

/** Map of `username@http(s)://host:port/pathPrefix` to cookies */
export const cookiesMap = new Map<string, string[]>();

/** Log out of CSP sessions specified in the `sessions` array, or all known sessions if no argument was passed. */
export async function logoutOfSessions(sessions?: string[]): Promise<void> {
  const httpsAgent = new httpsModule.Agent({
    rejectUnauthorized: vscode.workspace.getConfiguration("http").get("proxyStrictSSL"),
  });
  return Promise.allSettled(
    (sessions ?? Array.from(cookiesMap.keys())).map((session) => {
      const cookie = cookiesMap.get(session);
      if (!cookie) return;
      cookiesMap.delete(session);
      const url = session.slice(session.indexOf("@") + 1);
      return axios.head(`${url}/api/atelier/?CacheLogout=end`, {
        headers: {
          Cookie: cookie,
        },
        httpsAgent,
      });
    })
  ).then(() => {}); // Returned object isn't needed
}

export interface ConnectionSettings {
  serverName: string;
  active: boolean;
  apiVersion?: number;
  serverVersion?: string;
  https: boolean;
  host: string;
  port: number;
  superserverPort?: number;
  pathPrefix?: string;
  ns?: string;
  auth: Authorization;
  docker?: boolean;
  dockerService?: string;
  unicode?: boolean;
}

/**
 * The connection that `buildConnection` finds in settings. One of:
 * - a named server and its settings entry, named by the scope itself (a workspace folder's name, or the server of an
 *   isfs://server:ns/ authority) or by objectscript.conn.server
 * - a docker-compose connection and its resolved spec, if there is one
 * - neither, which means objectscript.conn itself
 */
type Connection =
  | { server: { serverName: string; jsonSpec: IJSONServerSpec; active: boolean } }
  | { docker: ConnSpec | undefined }
  | Record<string, never>;

/**
 * A copy of `auth` with its secret removed. Only `settingsPassword`, the plaintext password from settings, is put back.
 * A password from secret storage or from a prompt is not ours to pass on.
 */
function settingsAuth(auth: Authorization, settingsPassword: string | undefined): Authorization {
  const copy: Authorization = auth.clone();
  copy.clear();
  if (settingsPassword) copy.resolve({ accessToken: settingsPassword });
  return copy;
}

function endpointSettings({
  webServer: { scheme, host, port, pathPrefix = "" },
  superServer,
}: Pick<IJSONServerSpec, "webServer" | "superServer">) {
  return { https: scheme === "https", host, port, pathPrefix, superserverPort: superServer?.port };
}

export class AtelierAPI {
  private readonly _config: ConnectionSettings;
  private namespace: string | undefined;
  public readonly configName: string;

  // when FileSystemProvider used
  public readonly externalServer: boolean;

  // record of the constructor argument
  public readonly wsOrFile?: string | vscode.Uri;

  public get ns(): string {
    return (this.namespace || this._config.ns || "").toUpperCase();
  }

  public get config(): ConnectionSettings {
    const { serverName, active = false, https = false, pathPrefix = "" } = this._config;
    const auth = this._config.auth.clone();
    const ns = this.namespace || this._config.ns;
    const wsKey = this.configName;
    const host = this.externalServer ? this._config.host : workspaceState.get(wsKey + ":host", this._config.host);
    const port = this.externalServer ? this._config.port : workspaceState.get(wsKey + ":port", this._config.port);
    const superserverPort = this.externalServer
      ? this._config.superserverPort
      : workspaceState.get(wsKey + ":superserverPort", this._config.superserverPort);
    if (!this.configOnly) auth.resolve({ accessToken: workspaceState.get(wsKey + ":password", undefined) });
    const apiVersion = workspaceState.get(wsKey + ":apiVersion", DEFAULT_API_VERSION);
    const serverVersion = workspaceState.get(wsKey + ":serverVersion", DEFAULT_SERVER_VERSION);
    const docker = workspaceState.get(wsKey + ":docker", false);
    const dockerService = workspaceState.get<string>(wsKey + ":dockerService");
    const unicode = workspaceState.get(wsKey + ":unicode", true);
    return {
      serverName,
      active,
      apiVersion,
      serverVersion,
      https,
      host,
      port,
      superserverPort,
      pathPrefix,
      ns,
      unicode,
      auth,
      docker,
      dockerService,
    };
  }

  private transformNameIfCsp(filename: string): string {
    // If a CSP file, change from
    // \csp\user\... to
    // csp/user/...
    if (filename.startsWith("\\")) {
      return filename.substring(1).replace(/\\/g, "/");
    }
    return filename;
  }

  public constructor(
    wsOrFile?: string | vscode.Uri,
    /**
     * Set when this instance only reports the connection to another extension.
     * It then holds no password beyond the plaintext one in settings.
     */
    private readonly configOnly: boolean = false
  ) {
    this.wsOrFile = wsOrFile;
    let workspaceFolderName = "";
    let namespace = "";
    if (wsOrFile) {
      if (wsOrFile instanceof vscode.Uri) {
        if (schemas.includes(wsOrFile.scheme)) {
          workspaceFolderName = wsOrFile.authority;
          const parts = workspaceFolderName.split(":");
          if (
            parts.length === 2 &&
            (config("intersystems.servers").has(parts[0].toLowerCase()) ||
              vscode.workspace.workspaceFolders?.find(
                (ws) => ws.uri.scheme === "file" && ws.name.toLowerCase() === parts[0].toLowerCase()
              ))
          ) {
            workspaceFolderName = parts[0];
            namespace = parts[1];
          } else {
            const { ns } = isfsConfig(wsOrFile);
            if (ns) {
              namespace = ns;
            }
          }
        } else {
          const wsFolderOfFile = vscode.workspace.getWorkspaceFolder(wsOrFile);
          if (wsFolderOfFile) {
            workspaceFolderName = wsFolderOfFile.name;
          }
        }
      } else {
        workspaceFolderName = wsOrFile;
      }
    }
    const name = workspaceFolderName || currentWorkspaceFolder();
    this.configName = name.toLowerCase();
    this._config = AtelierAPI.buildConnection(name, configOnly, namespace);
    // The scope's own name is the server name. Then objectscript.conn only supplies the namespace.
    this.externalServer = this.configName !== "" && this._config.serverName === this.configName;
  }

  public setNamespace(namespace: string): void {
    this.namespace = namespace;
  }

  /**
   * Manually set the connection spec for this object,
   * where `connSpec` is an entry of `resolvedConnSpecs`.
   */
  public setConnSpec(serverName: string, connSpec: ConnSpec): void {
    const {
      webServer: { scheme, host, port, pathPrefix = "" },
      auth,
    } = connSpec;
    this._config.auth = auth;
    this._config.https = scheme == "https";
    this._config.host = host;
    this._config.port = port;
    this._config.pathPrefix = pathPrefix;
    this._config.apiVersion = this._config.apiVersion || DEFAULT_API_VERSION;
    this._config.serverVersion = this._config.serverVersion || DEFAULT_SERVER_VERSION;
    this._config.docker = false;
    this._config.active = true;
    this._config.serverName = serverName;
  }

  public get active(): boolean {
    const { host = "", port = 0 } = this.config;
    return !!this._config.active && host.length > 0 && port > 0;
  }

  public get cookies(): string[] {
    return cookiesMap.get(this.mapKey()) ?? [];
  }

  public xdebugUrl(): string {
    const { host, https, port, apiVersion, pathPrefix } = this.config;
    const proto = https ? "wss" : "ws";
    return `${proto}://${host}:${port}${pathPrefix}/api/atelier/v${apiVersion}/%25SYS/debug`;
  }

  public terminalUrl(): string {
    const { host, https, port, apiVersion, pathPrefix } = this.config;
    return apiVersion! >= 7
      ? `${https ? "wss" : "ws"}://${host}:${port}${pathPrefix}/api/atelier/v${apiVersion}/%25SYS/terminal`
      : "";
  }

  public updateCookies(newCookies: string[]): void {
    const mapKey = this.mapKey();
    const cookies = cookiesMap.get(mapKey) ?? [];
    newCookies.forEach((cookie) => {
      const [cookieName] = cookie.split("=");
      const index = cookies.findIndex((el) => el.startsWith(cookieName));
      if (index >= 0) {
        cookies[index] = cookie;
      } else {
        cookies.push(cookie);
      }
    });
    cookiesMap.set(mapKey, cookies);
  }

  /** Return the key for getting values from connection-specific Maps for this connection */
  public mapKey(): string {
    const { host, https, port, auth } = this.config;
    let pathPrefix = this._config.pathPrefix || "";
    if (pathPrefix.length && !pathPrefix.startsWith("/")) {
      pathPrefix = "/" + pathPrefix;
    }
    return `${auth.username}@http${https ? "s" : ""}://${host}:${port}${pathPrefix}`;
  }

  private static buildConnection(
    workspaceFolderName: string,
    configOnly: boolean,
    namespace?: string
  ): ConnectionSettings {
    const conn = config("conn", workspaceFolderName);
    const smConfig = config("intersystems.servers", workspaceFolderName);
    const configName = workspaceFolderName.toLowerCase();
    const server = (serverName: string, active: boolean) => {
      const jsonSpec = smConfig.get<IJSONServerSpec>(serverName);
      return jsonSpec && { server: { serverName, jsonSpec, active } };
    };
    const connServer: string | undefined = conn.server;
    const connection: Connection =
      server(configName, !inactiveServerIds.has(configName)) ??
      (conn["docker-compose"] && extensionContext.extension.extensionKind !== vscode.ExtensionKind.Workspace
        ? { docker: resolvedConnSpecs.get(configName) }
        : // Connect to the server named in objectscript.conn
          // unless a docker-compose conn object exists and this extension isn't running remotely (i.e. within the dev container)
          (connServer && server(connServer, conn.active)) ||
          (conn["docker-compose"] ? { docker: resolvedConnSpecs.get(configName) } : {}));
    const ns = namespace?.toUpperCase() || conn.ns?.toUpperCase();
    if ("server" in connection) {
      const { serverName, jsonSpec, active } = connection.server;
      const resolved = resolvedConnSpecs.get(serverName);
      const spec = resolved ?? jsonSpec;
      const auth = resolved?.auth ?? new BasicAuthorization(jsonSpec.username, jsonSpec.password);
      return {
        serverName,
        active,
        docker: false,
        auth: configOnly ? settingsAuth(auth, jsonSpec.password) : auth,
        ...endpointSettings(spec),
        ns,
      };
    } else if ("docker" in connection && connection.docker) {
      return {
        serverName: "",
        active: true,
        docker: true,
        dockerService: conn["docker-compose"].service,
        auth: configOnly ? settingsAuth(connection.docker.auth, conn.password) : connection.docker.auth,
        ...endpointSettings(connection.docker),
        ns,
      };
    } else {
      // objectscript.conn itself. Also used for a docker-compose connection that is not resolved yet.
      return {
        ...conn,
        serverName: "",
        auth: new BasicAuthorization(conn.username, conn.password),
        ns,
      };
    }
  }

  public get connInfo(): string {
    const { port, docker, dockerService } = this.config;
    return (docker ? "docker" + (dockerService ? `:${dockerService}:${port}` : "") : this.serverId) + `[${this.ns}]`;
  }

  /** Return the server's name in `intersystems.servers` if it exists, else its `host:port/pathPrefix` */
  public get serverId(): string {
    const { serverName, host, port, pathPrefix } = this.config;
    return serverName && serverName !== "" ? serverName : `${host}:${port}${pathPrefix}`;
  }

  private async request(
    minVersion: number,
    method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
    path?: string,
    body?: any,
    params?: any,
    headers?: any,
    options?: {
      /** Abort the request if it hasn't completed within this many milliseconds. */
      timeout?: number;
      /** Suppress writing this request/response to the ObjectScript output channel, even when `objectscript.outputRESTTraffic` is on. */
      noOutput?: boolean;
      /** On a 401 response, suppress the automatic single retry with fresh credentials. */
      _retriedAfter401?: boolean;
    }
  ): Promise<any> {
    const { active, apiVersion, host, port, https } = this.config;
    if (!active || !port || !host) {
      return Promise.reject();
    }
    if (minVersion > apiVersion!) {
      return Promise.reject(`${path} not supported by API version ${apiVersion}`);
    }
    const originalPath = path;
    if (minVersion && minVersion > 0) {
      path = `v${apiVersion}/${path}`;
    }
    headers = {
      ...headers,
      Accept: "application/json",
    };
    const buildParams = (): string => {
      if (!params) {
        return "";
      }
      const result: string[] = [];
      Object.keys(params).forEach((key) => {
        const value = params[key];
        if (typeof value === "boolean") {
          result.push(`${key}=${value ? "1" : "0"}`);
        } else if (value && value !== "") {
          result.push(`${key}=${encodeURIComponent(value)}`);
        }
      });
      return result.length ? "?" + result.join("&") : "";
    };
    if (body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    headers["Cache-Control"] = "no-cache";

    const proto = https ? "https" : "http";
    const httpsAgent = new httpsModule.Agent({
      rejectUnauthorized: vscode.workspace.getConfiguration("http").get("proxyStrictSSL"),
    });

    let pathPrefix = this._config.pathPrefix || "";
    if (pathPrefix.length && !pathPrefix.startsWith("/")) {
      pathPrefix = "/" + pathPrefix;
    }

    path = encodeURI(`${pathPrefix}/api/atelier/${path || ""}`) + buildParams();

    const cookies = this.cookies;
    const mapKey = this.mapKey();
    let auth: Promise<any> | undefined;
    let authRequest = authRequestMap.get(mapKey);
    if (cookies.length || (method === "HEAD" && !originalPath)) {
      if (!cookies.length && this.config.auth.resolved()) {
        // UnknownUser's header is "", which we don't want to send
        const header = this.config.auth.httpAuthorizationHeader;
        if (header) {
          headers["Authorization"] = header;
        }
      }
      auth = Promise.resolve(cookies);
    } else if (!cookies.length) {
      if (!authRequest) {
        // Recursion point
        authRequest = this.request(0, "HEAD", undefined, undefined, undefined, undefined, options);
        authRequestMap.set(mapKey, authRequest);
      }
      auth = authRequest;
    }

    const outputTraffic = vscode.workspace.getConfiguration("objectscript").get<boolean>("outputRESTTraffic");
    let cookie;
    let reqTs: Date;
    const outputRequest = () => {
      outputChannel.appendLine(
        `+- REQUEST - ${(reqTs ?? new Date()).toLocaleTimeString()} ----------------------------`
      );
      outputChannel.appendLine(`${method} ${proto}://${host}:${port}${path}`);
      if (cookie) outputChannel.appendLine("COOKIE: <value>");
      for (const [h, v] of Object.entries(headers)) {
        // Don't output value of the Authorization header
        const hUpper = h.toUpperCase();
        outputChannel.appendLine(`${hUpper}: ${hUpper == "AUTHORIZATION" ? "<value>" : v}`);
      }
      if (body) {
        outputChannel.appendLine(
          `Body:\n${headers["Content-Type"] == "application/json" ? JSON.stringify(body, null, 2) : body}`
        );
      }
    };
    try {
      cookie = await auth!;
      reqTs = new Date();
      const response = await axios.request({
        method,
        url: `${proto}://${host}:${port}${path}`,
        headers: {
          ...headers,
          Cookie: cookie,
        },
        data: body,
        withCredentials: true,
        httpsAgent,
        signal: options?.timeout ? AbortSignal.timeout(options.timeout) : undefined,
        validateStatus: (status) => status < 504,
      });
      if (outputTraffic) {
        outputRequest();
        outputChannel.appendLine(`+- RESPONSE - ${new Date().toLocaleTimeString()} ---------------------------`);
        outputChannel.appendLine(`${response.status} ${response.statusText}`);
        for (const [h, v] of Object.entries(response.headers)) {
          // Don't output value of the Set-Cookie header
          const hUpper = h.toUpperCase();
          outputChannel.appendLine(`${hUpper}: ${hUpper == "SET-COOKIE" ? "<value>" : v}`);
        }
        if (response.data) {
          outputChannel.appendLine(
            `Body:\n${typeof response.data == "object" ? JSON.stringify(response.data, null, 2) : response.data}`
          );
        }
        outputChannel.appendLine(`+- END ----------------------------------------------`);
      }
      if (response.status === 503) {
        // User likely ran out of licenses
        throw {
          statusCode: response.status,
          message: response.statusText,
          errorText: `The server at ${host}:${port}${pathPrefix} is unavailable. Check License Usage.`,
        };
      }
      if (response.status === 401) {
        authRequestMap.delete(mapKey);
        cookiesMap.delete(mapKey);
        if (this.wsOrFile) {
          if (!options?._retriedAfter401) {
            return this.request(minVersion, method, originalPath, body, params, headers, {
              ...options,
              _retriedAfter401: true,
            });
          }
          setTimeout(() => {
            ensureConnection(
              this.config.auth.resolved(),
              typeof this.wsOrFile === "object" ? this.wsOrFile : undefined,
              true
            );
          }, 500);
        }
        throw { statusCode: response.status, message: response.statusText };
      }
      this.updateCookies(response.headers["set-cookie"] || []);
      if (method === "HEAD") {
        if (!originalPath) {
          authRequestMap.delete(mapKey);
          return this.cookies;
        } else if (response.status >= 400) {
          // The HEAD /doc request errored out
          throw { statusCode: response.status, message: response.statusText, errorText: "" };
        } else {
          // The HEAD /doc request succeeded
          return response.headers["etag"];
        }
      }

      // Not Modified
      if (response.status === 304) {
        throw { statusCode: response.status, message: response.statusText };
      }

      if (typeof response.data != "object") {
        throw {
          statusCode: response.status,
          message: response.statusText,
          errorText: `Body of '${response.status} ${response.statusText}' response to ${path} request is not JSON. Is the web server suppressing detailed errors?`,
        };
      }
      const data: Atelier.Response = response.data;

      // Decode encoded content
      if (data.result && data.result.enc && data.result.content) {
        data.result.enc = false;
        data.result.content = Buffer.from(data.result.content.join(""), "base64");
      }

      // Handle console output
      if (data.console) {
        // Let Studio actions handle their console output
        const isStudioAction =
          data.result.content != undefined &&
          data.result.content.length !== 0 &&
          data.result.content[0] != undefined &&
          data.result.content[0].action != undefined;
        if (!isStudioAction && !options?.noOutput) {
          outputConsole(data.console);
        }
      }

      // Handle any errors
      if (data.status.summary !== "") {
        // This is a 500 server error, a query request with malformed SQL or a failed compile (which will have a 200 OK status)
        throw { statusCode: response.status, message: response.statusText, errorText: data.status.summary };
      }
      if (data.result.status && data.result.status !== "") {
        // This could be a 4XX error on a doc request
        // or a 200 from a deleteDoc request for which server-side source control blocked deletion
        throw { statusCode: response.status, message: response.statusText, errorText: data.result.status };
      }
      if (response.status >= 400) {
        // The request errored out, but didn't give us an error string back
        throw { statusCode: response.status, message: response.statusText, errorText: "" };
      }

      // Handle headers for the /work endpoints by storing the header values in the result object
      if (originalPath && originalPath.endsWith("/work") && method == "POST") {
        // This is a POST /work request, so we need to get the Location header
        data.result.location = response.headers["location"];
      } else if (originalPath && /^[^/]+\/work\/[^/]+$/.test(originalPath)) {
        // This is a GET or DELETE /work request, so we need to check the Retry-After header
        if (response.headers["retry-after"]) {
          data.retryafter = response.headers["retry-after"];
        }
      }

      return data;
    } catch (error: any) {
      if (
        error?.message?.includes("Connection: close") &&
        path?.includes("/doc/") &&
        headers &&
        headers["IF-NONE-MATCH"]
      ) {
        // This "Parse Error: Data after `Connection: close`" error is caused by
        // stricter behavior in the llhttp library introduced in Node 22/VS Code 1.101.0.
        // This only affects servers that use IIS as a web server, and it only occurs
        // when a 304 Not Modified response is sent from the server.
        // See https://github.com/intersystems-community/vscode-objectscript/issues/1583
        if (outputTraffic) {
          outputRequest();
          outputChannel.appendLine(`+- RESPONSE -----------------------------------------`);
          outputChannel.appendLine("304 Not Modified");
          outputChannel.appendLine(`+- END ----------------------------------------------`);
        }
        throw { statusCode: 304, message: "Not Modified" };
      }
      if (outputTraffic && !error.statusCode) {
        // Only output errors here if they were "hard" errors, not HTTP response errors
        outputRequest();
        outputChannel.appendLine(`+- ERROR --------------------------------------------`);
        outputChannel.appendLine(stringifyError(error));
        outputChannel.appendLine(`+- END ----------------------------------------------`);
      }
      // always discard the cached authentication promise
      authRequestMap.delete(mapKey);

      // In some cases schedule an automatic retry.
      // ENOTFOUND occurs if, say, the VPN to the server's network goes down.
      if (["ECONNREFUSED", "ENOTFOUND", "ECONNABORTED", "ERR_CANCELED"].includes(error.code)) {
        // The cached cookie is unusable once the connection itself has failed; discard it
        // so the next request re-authenticates instead of resending a stale cookie.
        cookiesMap.delete(mapKey);
        panel.text = `${this.connInfo} $(debug-disconnect)`;
        panel.tooltip = "Disconnected";
        workspaceState.update(this.configName + ":host", undefined);
        workspaceState.update(this.configName + ":port", undefined);
        setTimeout(() => ensureConnection(false, undefined, true), 30000);
      }
      throw error;
    }
  }

  public serverInfo(checkNs = true, timeout?: number): Promise<Atelier.Response<Atelier.Content<Atelier.ServerInfo>>> {
    return this.request(0, "GET", undefined, undefined, undefined, undefined, { timeout }).then((info) => {
      if (info && info.result && info.result.content && info.result.content.api > 0) {
        const data = info.result.content;
        const apiVersion = data.api;
        const serverVersion = semver.coerce(
          data.version
            .slice(data.version.indexOf(") ") + 2)
            .split(" ")
            .shift()
        )!.version;
        // The build number in $ZVERSION ends with a capital "U" for a Unicode installation
        const unicode = /\(Build [\d_]+U\)/.test(data.version);
        if (this.ns && this.ns.length && !data.namespaces.includes(this.ns) && checkNs) {
          throw {
            code: "WrongNamespace",
            message: `This server does not have specified namespace '${
              this.ns
            }'.\nYou must select one of the following: ${data.namespaces.join(", ")}.`,
          };
        }
        return Promise.all([
          workspaceState.update(this.configName + ":apiVersion", apiVersion),
          workspaceState.update(this.configName + ":serverVersion", serverVersion),
          workspaceState.update(this.configName + ":unicode", unicode),
        ]).then(() => info);
      }
    });
  }

  // api v1+
  public getDocNames({
    generated = false,
    category = "*",
    type = "*",
    filter = "",
  }: {
    generated?: boolean;
    category?: string;
    type?: string;
    filter?: string;
  }): Promise<Atelier.Response> {
    return this.request(1, "GET", `${this.ns}/docnames/${category}/${type}`, null, {
      filter,
      generated,
    });
  }

  // api v1+
  public headDoc(name: string): Promise<string> {
    return this.request(1, "HEAD", `${this.ns}/doc/${name}`);
  }

  // api v1+
  public getDoc(
    name: string,
    scope: vscode.Uri | string,
    mtime?: number,
    storageOnly = false,
    forceBinary = false
  ): Promise<Atelier.Response<Atelier.Document>> {
    const params: Record<string, string> = {};
    name = this.transformNameIfCsp(name);
    if (
      this.config.apiVersion! >= 4 &&
      vscode.workspace
        .getConfiguration(
          "objectscript",
          typeof scope == "string"
            ? // If scope is a string, then it's a workspace folder name
              vscode.workspace.workspaceFolders?.find((f) => f.name.toLowerCase() == scope.toLowerCase())
            : scope
        )
        .get("multilineMethodArgs")
    ) {
      params.format = "udl-multiline";
    }
    if (storageOnly) params.storageOnly = "1";
    if (forceBinary) params.binary = "1";
    return this.request(
      1,
      "GET",
      `${this.ns}/doc/${name}`,
      null,
      params,
      // headers
      mtime && mtime > 0 ? { "IF-NONE-MATCH": new Date(mtime).toISOString().replace(/T|Z/g, " ").trim() } : undefined
    );
  }

  // api v1+
  public deleteDoc(name: string): Promise<Atelier.Response<Atelier.Document>> {
    return this.request(1, "DELETE", `${this.ns}/doc/${name}`);
  }

  // v1+
  public deleteDocs(docs: string[]): Promise<Atelier.Response<Atelier.Document[]>> {
    return this.request(1, "DELETE", `${this.ns}/docs`, docs);
  }

  // v1+
  public putDoc(
    name: string,
    data: { enc: boolean; content: string[]; mtime: number },
    ignoreConflict?: boolean
  ): Promise<Atelier.Response<Atelier.Document>> {
    const params = { ignoreConflict };
    name = this.transformNameIfCsp(name);
    const headers = {};
    if (!ignoreConflict && data.mtime && data.mtime > 0) {
      headers["IF-NONE-MATCH"] = new Date(data.mtime).toISOString().replace(/T|Z/g, " ").trim();
    }
    return this.request(1, "PUT", `${this.ns}/doc/${name}`, data, params, headers);
  }

  // v1+
  public actionIndex(docs: string[]): Promise<Atelier.Response> {
    return this.request(1, "POST", `${this.ns}/action/index`, docs);
  }

  // v2+
  public actionSearch(params: {
    query: string;
    files?: string;
    sys?: boolean;
    gen?: boolean;
    max?: number;
    regex?: boolean;
    case?: boolean;
    wild?: boolean;
    word?: boolean;
  }): Promise<Atelier.Response<Atelier.SearchResult[]>> {
    params = {
      files: "*.cls,*.mac,*.int,*.inc",
      gen: false,
      sys: false,
      regex: false,
      case: false,
      wild: false,
      word: false,
      ...params,
    };
    return this.request(2, "GET", `${this.ns}/action/search`, null, params, null, { noOutput: true });
  }

  // v1+
  public actionQuery(query: string, parameters: string[]): Promise<Atelier.Response> {
    return this.request(1, "POST", `${this.ns}/action/query`, {
      parameters,
      query,
    });
  }

  // v1+
  public actionCompile(docs: string[], flags?: string, source = false): Promise<Atelier.Response> {
    docs = docs.map((doc) => this.transformNameIfCsp(doc));
    return this.request(1, "POST", `${this.ns}/action/compile`, docs, {
      flags,
      source,
    });
  }

  public cvtXmlUdl(source: string): Promise<Atelier.Response> {
    return this.request(1, "POST", `${this.ns}/cvt/xml/doc`, source, {}, { "Content-Type": "application/xml" });
  }

  // v2+
  public getmacrodefinition(docname: string, macroname: string, includes: string[]): Promise<Atelier.Response> {
    return this.request(2, "POST", `${this.ns}/action/getmacrodefinition`, {
      docname,
      includes,
      macroname,
    });
  }

  // v2+
  public getmacrolocation(docname: string, macroname: string, includes: string[]): Promise<Atelier.Response> {
    return this.request(2, "POST", `${this.ns}/action/getmacrolocation`, {
      docname,
      includes,
      macroname,
    });
  }

  // v2+
  public getmacrolist(docname: string, includes: string[]): Promise<Atelier.Response> {
    return this.request(2, "POST", `${this.ns}/action/getmacrolist`, {
      docname,
      includes,
    });
  }

  // v1+
  public getJobs(system: boolean): Promise<Atelier.Response> {
    const params = {
      system,
    };
    return this.request(1, "GET", `%SYS/jobs`, null, params);
  }

  // v1+
  public getCSPApps(detail = false, nsOverride?: string): Promise<Atelier.Response> {
    const params = {
      detail: detail ? 1 : 0,
    };
    return this.request(1, "GET", `%SYS/cspapps/${nsOverride || this.ns || ""}`, null, params);
  }

  // v1+
  public queueAsync(request: Atelier.AsyncRequest, noOutput = false): Promise<Atelier.Response> {
    return this.request(1, "POST", `${this.ns}/work`, request, undefined, undefined, { noOutput });
  }

  // v1+
  public pollAsync(id: string, noOutput = false): Promise<Atelier.Response> {
    return this.request(1, "GET", `${this.ns}/work/${id}`, undefined, undefined, { noOutput });
  }

  // v1+
  public cancelAsync(id: string): Promise<Atelier.Response> {
    return this.request(1, "DELETE", `${this.ns}/work/${id}`);
  }

  /**
   * Calls `cancelAsync()` repeatedly until the cancellation is confirmed.
   * The wait time between requests is 1 second.
   */
  public async verifiedCancel(id: string, compile = true): Promise<Atelier.Response> {
    if (compile) {
      outputChannel.appendLine(
        "\nWARNING: Compilation was cancelled. Partially-compiled documents may result in unexpected behavior."
      );
      outputChannel.show(true);
    }
    let cancelResp = await this.cancelAsync(id);
    while (cancelResp.retryafter) {
      await new Promise((resolve) => {
        setTimeout(resolve, 1000);
      });
      cancelResp = await this.cancelAsync(id);
    }
    return cancelResp;
  }

  /**
   * Recursive function that calls `pollAsync()` repeatedly until we get a result or the user cancels the request.
   * The wait time between requests starts at 50ms and increases exponentially, with a max wait of 15 seconds.
   */
  private async getAsyncResult(id: string, wait: number, token: vscode.CancellationToken): Promise<Atelier.Response> {
    const pollResp = await this.pollAsync(id);
    if (token.isCancellationRequested) {
      // The user cancelled the request, so cancel it on the server
      return this.verifiedCancel(id);
    }
    if (pollResp.retryafter) {
      await new Promise((resolve) => {
        setTimeout(resolve, wait);
      });
      if (token.isCancellationRequested) {
        // The user cancelled the request, so cancel it on the server
        return this.verifiedCancel(id);
      }
      return this.getAsyncResult(id, wait < 10000 ? wait ** 1.075 : 15000, token);
    }
    return pollResp;
  }

  /**
   * Use the undocumented /work endpoints to compile `docs` asynchronously.
   */
  public async asyncCompile(
    docs: string[],
    token: vscode.CancellationToken,
    flags?: string,
    source = false
  ): Promise<Atelier.Response> {
    // Queue the compile request
    return this.queueAsync({
      request: "compile",
      documents: docs.map((doc) => this.transformNameIfCsp(doc)),
      source,
      flags,
    }).then((queueResp) => {
      // Request was successfully queued, so get the ID
      const id: string = queueResp.result.location;
      if (token.isCancellationRequested) {
        // The user cancelled the request, so cancel it on the server
        return this.verifiedCancel(id);
      }

      // Poll until we get a result or the user cancels the request
      return this.getAsyncResult(id, 50, token);
    });
  }

  // v1+
  public async getNamespace(nsOverride?: string): Promise<Atelier.Response> {
    return this.request(1, "GET", nsOverride || this.ns);
  }

  // v1+
  public async getEnsClassList(type: number): Promise<Atelier.Response> {
    return this.request(1, "GET", `${this.ns}/ens/classes/${type}`);
  }

  // v2+
  public async getCSPDebugId(): Promise<Atelier.Response<Atelier.Content<number>>> {
    return this.request(2, "GET", "%SYS/cspdebugid");
  }

  // v7+
  public async actionXMLExport(body: string[]): Promise<Atelier.Response<Atelier.Content<string[]>>> {
    return this.request(7, "POST", `${this.ns}/action/xml/export`, body);
  }

  // v7+
  public async actionXMLLoad(
    body: { file: string; content: string[]; selected?: string[] }[]
  ): Promise<Atelier.Response<Atelier.Content<{ file: string; imported: string[]; status: string }[]>>> {
    return this.request(7, "POST", `${this.ns}/action/xml/load`, body);
  }

  // v7+
  public async actionXMLList(
    body: { file: string; content: string[] }[]
  ): Promise<
    Atelier.Response<Atelier.Content<{ file: string; documents: { name: string; ts: string }[]; status: string }[]>>
  > {
    return this.request(7, "POST", `${this.ns}/action/xml/list`, body);
  }
}
