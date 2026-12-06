import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

function makeUri(scheme, fsPath, raw) {
  const pathStr = fsPath || ""
  return {
    scheme,
    authority: "",
    path: pathStr,
    query: "",
    fragment: "",
    fsPath: pathStr,
    with(change = {}) {
      return makeUri(
        change.scheme ?? scheme,
        change.path ?? pathStr,
        raw
      )
    },
    toString() {
      return raw || (scheme === "file" ? `file://${pathStr}` : `${scheme}://${pathStr}`)
    },
    toJSON() {
      return { scheme, path: pathStr, fsPath: pathStr }
    },
  }
}

class HeadlessEventEmitter {
  constructor() {
    this._listeners = new Set()
    this.event = (listener, thisArgs, disposables) => {
      const fn = thisArgs ? listener.bind(thisArgs) : listener
      this._listeners.add(fn)
      const disp = { dispose: () => this._listeners.delete(fn) }
      if (Array.isArray(disposables)) disposables.push(disp)
      return disp
    }
  }
  fire(data) {
    for (const fn of Array.from(this._listeners)) {
      try {
        fn(data)
      } catch {
        // isolate subscriber errors
      }
    }
  }
  dispose() {
    this._listeners.clear()
  }
}

class HeadlessDisposable {
  constructor(callOnDispose) {
    this._fn = typeof callOnDispose === "function" ? callOnDispose : () => {}
  }
  dispose() {
    try {
      this._fn()
    } catch {
      // ignore
    }
  }
  static from(...items) {
    return new HeadlessDisposable(() => {
      for (const item of items) item?.dispose?.()
    })
  }
}

function makeMemento(filePath) {
  let data = {}
  if (filePath && existsSync(filePath)) {
    try {
      data = JSON.parse(readFileSync(filePath, "utf8")) || {}
    } catch {
      data = {}
    }
  }
  const persist = () => {
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8")
  }
  return {
    keys: () => Object.keys(data),
    get: (key, defaultValue) => (key in data ? data[key] : defaultValue),
    update: async (key, value) => {
      if (value === undefined) delete data[key]
      else data[key] = value
      persist()
    },
    setKeysForSync: () => {},
  }
}

/**
 * Minimal headless `vscode` API shim used ONLY when loading the unmodified original
 * `google.google-antigravity` extension outside VS Code (e.g. inside Lessgravity Engine).
 *
 * CRITICAL: Must be a plain object with own enumerable properties because original
 * `extension.js` loads vscode via `Object.assign(exports, require('vscode'))`.
 */
export function createHeadlessVscodeApi(options = {}) {
  const configValues = { ...(options.config || {}) }
  const registeredCommands = new Map()
  const onConfigChange = new HeadlessEventEmitter()
  const noopEvent = () => ({ dispose() {} })
  const log = options.log || (() => {})
  const onNotify = options.onNotify || (() => {})

  const Uri = {
    parse(str) {
      const s = String(str || "")
      const idx = s.indexOf(":")
      const scheme = idx > 0 ? s.slice(0, idx) : "file"
      const rest = idx > 0 ? s.slice(idx + 1).replace(/^\/\//, "") : s
      return makeUri(scheme, rest, s)
    },
    file(p) {
      const abs = resolve(String(p || ""))
      return makeUri("file", abs)
    },
    joinPath(base, ...segments) {
      const joined = join(base?.fsPath || base?.path || "", ...segments)
      return makeUri(base?.scheme || "file", joined)
    },
  }

  const workspaceFs = {
    async readFile(uri) {
      return new Uint8Array(readFileSync(uri.fsPath))
    },
    async writeFile(uri, content) {
      mkdirSync(dirname(uri.fsPath), { recursive: true })
      writeFileSync(uri.fsPath, Buffer.from(content))
    },
    async createDirectory(uri) {
      mkdirSync(uri.fsPath, { recursive: true })
    },
    async delete(uri, opts) {
      rmSync(uri.fsPath, { recursive: Boolean(opts?.recursive), force: true })
    },
    async stat(uri) {
      const st = statSync(uri.fsPath)
      return {
        type: st.isDirectory() ? 2 : 1,
        ctime: st.ctimeMs,
        mtime: st.mtimeMs,
        size: st.size,
      }
    },
    async readDirectory(uri) {
      return readdirSync(uri.fsPath, { withFileTypes: true }).map((d) => [
        d.name,
        d.isDirectory() ? 2 : 1,
      ])
    },
  }

  const getConfigSection = (section = "") => {
    const prefix = section ? `${section}.` : ""
    const readKey = (key) => {
      const full = `${prefix}${key}`
      if (full in configValues) return configValues[full]
      if (key in configValues) return configValues[key]
      return undefined
    }
    return {
      get: (key, defaultValue) => {
        const val = readKey(key)
        return val !== undefined ? val : defaultValue
      },
      has: (key) => readKey(key) !== undefined,
      inspect: (key) => {
        const val = readKey(key)
        return {
          key: `${prefix}${key}`,
          globalValue: val,
          defaultValue: undefined,
          workspaceValue: undefined,
          workspaceFolderValue: undefined,
        }
      },
      update: async (key, value) => {
        configValues[`${prefix}${key}`] = value
        onConfigChange.fire({ affectsConfiguration: (s) => `${prefix}${key}`.startsWith(s) })
      },
    }
  }

  const outputChannel = {
    name: "Antigravity",
    logLevel: 3,
    onDidChangeLogLevel: noopEvent,
    trace: (v) => log("info", String(v || "")),
    debug: (v) => log("info", String(v || "")),
    info: (v) => log("info", String(v || "")),
    warn: (v) => log("warn", String(v || "")),
    error: (v) => log("error", String(v || "")),
    append: (v) => log("info", String(v || "")),
    appendLine: (v) => log("info", String(v || "")),
    replace: () => {},
    clear: () => {},
    show: () => {},
    hide: () => {},
    dispose: () => {},
  }

  const statusBarItem = {
    text: "",
    tooltip: "",
    command: undefined,
    color: undefined,
    backgroundColor: undefined,
    show: () => {},
    hide: () => {},
    dispose: () => {},
  }

  const api = {
    version: "1.99.0",
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    CommentMode: { Editing: 0, Preview: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    CommentThreadFocus: { Reply: 1, Comment: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    DecorationRangeBehavior: { OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 },
    EndOfLine: { LF: 1, CRLF: 2 },
    FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
    NotebookCellKind: { Markup: 1, Code: 2 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
    TextDocumentSaveReason: { Manual: 1, AfterDelay: 2, FocusOut: 3 },
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
    UIKind: { Desktop: 1, Web: 2 },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    EventEmitter: HeadlessEventEmitter,
    Disposable: HeadlessDisposable,
    CodeLens: class CodeLens {
      constructor(range, command) {
        this.range = range
        this.command = command
      }
    },
    NotebookCellData: class NotebookCellData {
      constructor(kind, value, languageId) {
        this.kind = kind
        this.value = value
        this.languageId = languageId
      }
    },
    TabInputText: class TabInputText {
      constructor(uri) {
        this.uri = uri
      }
    },
    TabInputTextDiff: class TabInputTextDiff {
      constructor(original, modified) {
        this.original = original
        this.modified = modified
      }
    },
    TabInputNotebook: class TabInputNotebook {
      constructor(uri, notebookType) {
        this.uri = uri
        this.notebookType = notebookType
      }
    },
    TabInputNotebookDiff: class TabInputNotebookDiff {
      constructor(original, modified, notebookType) {
        this.original = original
        this.modified = modified
        this.notebookType = notebookType
      }
    },
    TextEdit: class TextEdit {
      constructor(range, newText) {
        this.range = range
        this.newText = newText
      }
      static replace(range, newText) {
        return new TextEdit(range, newText)
      }
      static insert(position, newText) {
        return new TextEdit(position, newText)
      }
      static delete(range) {
        return new TextEdit(range, "")
      }
    },
    WorkspaceEdit: class WorkspaceEdit {
      replace() {}
      insert() {}
      delete() {}
      set() {}
      entries() {
        return []
      }
    },
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id
      }
    },
    ThemeIcon: class ThemeIcon {
      constructor(id, color) {
        this.id = id
        this.color = color
      }
    },
    Position: class Position {
      constructor(line, character) {
        this.line = line
        this.character = character
      }
    },
    Range: class Range {
      constructor(start, end) {
        this.start = start
        this.end = end
      }
    },
    Selection: class Selection {
      constructor(anchor, active) {
        this.anchor = anchor
        this.active = active
      }
    },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base
        this.pattern = pattern
      }
    },
    FileSystemError: Object.assign(class FileSystemError extends Error {}, {
      FileNotFound: (m) => new Error(`FileNotFound: ${m || ""}`),
      FileExists: (m) => new Error(`FileExists: ${m || ""}`),
      NoPermissions: (m) => new Error(`NoPermissions: ${m || ""}`),
    }),
    Uri,
    workspace: {
      fs: workspaceFs,
      workspaceFolders: [],
      textDocuments: [],
      notebookDocuments: [],
      getConfiguration: getConfigSection,
      onDidChangeConfiguration: onConfigChange.event,
      onDidChangeWorkspaceFolders: noopEvent,
      onDidOpenTextDocument: noopEvent,
      onDidChangeTextDocument: noopEvent,
      onDidCloseTextDocument: noopEvent,
      onDidSaveTextDocument: noopEvent,
      onDidSaveNotebookDocument: noopEvent,
      onWillRenameFiles: noopEvent,
      onWillSaveTextDocument: noopEvent,
      applyEdit: async () => true,
      createFileSystemWatcher: () => ({
        onDidCreate: noopEvent,
        onDidChange: noopEvent,
        onDidDelete: noopEvent,
        dispose: () => {},
      }),
      openTextDocument: async () => ({}),
      openNotebookDocument: async () => ({}),
      registerFileSystemProvider: () => ({ dispose() {} }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
    },
    window: {
      activeTextEditor: undefined,
      activeNotebookEditor: undefined,
      activeTerminal: undefined,
      terminals: [],
      visibleTextEditors: [],
      visibleNotebookEditors: [],
      activeColorTheme: { kind: 2 },
      state: { focused: true },
      tabGroups: {
        all: [],
        activeTabGroup: { tabs: [] },
        onDidChangeTabs: noopEvent,
        onDidChangeTabGroups: noopEvent,
        close: async () => true,
      },
      onDidChangeActiveColorTheme: noopEvent,
      createOutputChannel: () => outputChannel,
      createStatusBarItem: () => ({ ...statusBarItem }),
      createTerminal: () => ({ show() {}, sendText() {}, dispose() {} }),
      createTextEditorDecorationType: () => ({ dispose() {} }),
      createWebviewPanel: () => ({
        webview: { html: "", onDidReceiveMessage: noopEvent, postMessage: async () => true, asWebviewUri: (u) => u },
        onDidDispose: noopEvent,
        onDidChangeViewState: noopEvent,
        reveal: () => {},
        dispose: () => {},
      }),
      registerWebviewViewProvider: () => ({ dispose() {} }),
      registerCustomEditorProvider: () => ({ dispose() {} }),
      registerUriHandler: () => ({ dispose() {} }),
      onDidChangeActiveTerminal: noopEvent,
      onDidChangeActiveTextEditor: noopEvent,
      onDidChangeActiveNotebookEditor: noopEvent,
      onDidChangeTextEditorSelection: noopEvent,
      onDidChangeTextEditorVisibleRanges: noopEvent,
      onDidChangeNotebookEditorVisibleRanges: noopEvent,
      onDidChangeVisibleTextEditors: noopEvent,
      onDidChangeWindowState: noopEvent,
      onDidOpenTerminal: noopEvent,
      onDidCloseTerminal: noopEvent,
      onDidStartTerminalShellExecution: noopEvent,
      onDidEndTerminalShellExecution: noopEvent,
      setStatusBarMessage: () => ({ dispose() {} }),
      showInformationMessage: async (msg) => {
        onNotify({ level: "info", message: String(msg || "") })
        return undefined
      },
      showWarningMessage: async (msg) => {
        onNotify({ level: "warn", message: String(msg || "") })
        return undefined
      },
      showErrorMessage: async (msg) => {
        onNotify({ level: "error", message: String(msg || "") })
        return undefined
      },
      showInputBox: async () => undefined,
      showQuickPick: async () => undefined,
      showSaveDialog: async () => undefined,
      showTextDocument: async () => undefined,
      showNotebookDocument: async () => undefined,
      withProgress: async (_opts, task) => task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: noopEvent }),
    },
    commands: {
      registerCommand: (id, handler) => {
        registeredCommands.set(id, handler)
        return { dispose: () => registeredCommands.delete(id) }
      },
      executeCommand: async (id, ...args) => {
        const fn = registeredCommands.get(id)
        return fn ? await fn(...args) : undefined
      },
    },
    env: {
      appName: "Visual Studio Code",
      uriScheme: "vscode",
      remoteName: undefined,
      uiKind: 1,
      isTelemetryEnabled: false,
      onDidChangeTelemetryEnabled: noopEvent,
      clipboard: { readText: async () => "", writeText: async () => {} },
      openExternal: async () => false,
      asExternalUri: async (u) => u,
    },
    extensions: {
      getExtension: () => undefined,
    },
    languages: {
      registerCodeLensProvider: () => ({ dispose() {} }),
    },
    comments: {
      createCommentController: () => ({ dispose() {} }),
    },
  }

  return api
}

/**
 * Builds the minimal VS Code `ExtensionContext` expected by `google.google-antigravity/extension.js`.
 */
export function createHeadlessExtensionContext({ extensionDir, storageDir, packageJson, vscodeApi }) {
  mkdirSync(storageDir, { recursive: true })
  const secretStore = makeMemento(join(storageDir, "secrets.json"))
  const secretEmitter = new HeadlessEventEmitter()
  return {
    subscriptions: [],
    extensionPath: extensionDir,
    extensionUri: vscodeApi.Uri.file(extensionDir),
    globalStorageUri: vscodeApi.Uri.file(join(storageDir, "globalStorage")),
    storageUri: vscodeApi.Uri.file(join(storageDir, "workspaceStorage")),
    logUri: vscodeApi.Uri.file(join(storageDir, "logs")),
    extensionMode: vscodeApi.ExtensionMode.Production,
    globalState: makeMemento(join(storageDir, "global-state.json")),
    workspaceState: makeMemento(join(storageDir, "workspace-state.json")),
    secrets: {
      get: async (key) => secretStore.get(key),
      store: async (key, value) => {
        await secretStore.update(key, value)
        secretEmitter.fire({ key })
      },
      delete: async (key) => {
        await secretStore.update(key, undefined)
        secretEmitter.fire({ key })
      },
      onDidChange: secretEmitter.event,
    },
    extension: {
      id: `${packageJson.publisher || "google"}.${packageJson.name || "google-antigravity"}`,
      extensionPath: extensionDir,
      extensionUri: vscodeApi.Uri.file(extensionDir),
      packageJSON: packageJson,
      isActive: true,
    },
  }
}
