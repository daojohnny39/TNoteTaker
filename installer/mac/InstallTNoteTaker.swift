// Install TNoteTaker, the app in TNoteTaker-Setup.dmg: a window around
// scripts/Install-TNoteTaker.command, which does the installing. The window picks the
// folder, shows the script's progress, asks the script's questions, and opens TNoteTaker
// at the end. The script tells it what's happening in lines that start with "::tnt "
// (see `tell` in the script).
//
// scripts/build-installer.mjs builds it (npm run installer, on a Mac).
//
// For tests:
//   --snapshot DIR       draws each page with made-up details into DIR as PNGs, then quits
//   TNT_SETUP_GUI_TEST=1 starts installing at once into TNT_SETUP_FOLDER, clicks the first
//                        button of every question, prints what the last page shows as
//                        JSON, and quits with the script's exit code. The script's own
//                        TNT_SETUP_* settings (UNATTENDED, APP_DIR, NO_HANDOFF) pass through.
//                        TNT_SETUP_GUI_TEST_STOP=N clicks Stop N seconds in. Asked for the
//                        Mac's password, it clicks Cancel.

import AppKit

let appName = "TNoteTaker"
let repo = "daojohnny39/TNoteTaker"
let owner = "Johnny"
let neededGB = 3
let deviceURL = URL(string: "https://github.com/login/device")!
// Homebrew hides sudo's "Sorry, try again", so a wrong password usually just brings the
// password sheet back.
let passwordTitle = "Type this Mac's password"
let passwordText = "Homebrew needs it to install the tools \(appName) uses. It's the password you log in to this Mac with. If this comes right back, the password wasn't right."

let home = FileManager.default.homeDirectoryForCurrentUser
// The script keeps the folder the last run used here, too.
let stateDir = home.appendingPathComponent("Library/Application Support/TNoteTaker-setup")
let logFile = stateDir.appendingPathComponent("installer-log.txt")
let environment = ProcessInfo.processInfo.environment
let testing = environment["TNT_SETUP_GUI_TEST"] == "1"

// MARK: - Folders (the same checks as the script's)

// The origin URL in DIR/.git/config, read from the file because git may not be installed yet.
func originURL(_ dir: URL) -> String? {
  guard let text = try? String(contentsOf: dir.appendingPathComponent(".git/config"), encoding: .utf8) else { return nil }
  var inOrigin = false
  for raw in text.components(separatedBy: .newlines) {
    let line = raw.trimmingCharacters(in: .whitespaces)
    if line.hasPrefix("[") {
      inOrigin = line == "[remote \"origin\"]"
      continue
    }
    guard inOrigin, let equals = line.firstIndex(of: "=") else { continue }
    if line[..<equals].trimmingCharacters(in: .whitespaces) == "url" {
      return line[line.index(after: equals)...].trimmingCharacters(in: .whitespaces)
    }
  }
  return nil
}

func isOurClone(_ dir: URL) -> Bool {
  guard let url = originURL(dir) else { return false }
  let name = NSRegularExpression.escapedPattern(for: repo)
  let pattern = "^(https://github\\.com/|git@github\\.com:|ssh://git@github\\.com/)\(name)(\\.git)?/?$"
  return url.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
}

// Missing, empty (Finder's .DS_Store aside), or already a copy of TNoteTaker.
func isUsable(_ dir: URL) -> Bool {
  var isFolder: ObjCBool = false
  guard FileManager.default.fileExists(atPath: dir.path, isDirectory: &isFolder) else { return true }
  guard isFolder.boolValue else { return false }
  if isOurClone(dir) { return true }
  guard let entries = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return false }
  return entries.allSatisfy { $0 == ".DS_Store" }
}

// The clone an installed TNoteTaker.app runs, from the stub scripts/mac-app.mjs wrote.
func appClone(_ app: String) -> URL? {
  guard let text = try? String(contentsOfFile: app + "/Contents/Resources/app/main.js", encoding: .utf8) else { return nil }
  let start = "const CLONE = \""
  for line in text.components(separatedBy: "\n") where line.hasPrefix(start) && line.hasSuffix("\";") {
    return URL(fileURLWithPath: String(line.dropFirst(start.count).dropLast(2)))
  }
  return nil
}

// The copy an earlier run set up, or ~/TNoteTaker.
func defaultFolder() -> URL {
  if let given = environment["TNT_SETUP_FOLDER"], !given.isEmpty {
    return URL(fileURLWithPath: (given as NSString).expandingTildeInPath)
  }
  var candidates: [URL] = []
  if let last = try? String(contentsOf: stateDir.appendingPathComponent("last-clone.txt"), encoding: .utf8) {
    candidates.append(URL(fileURLWithPath: last.trimmingCharacters(in: .whitespacesAndNewlines)))
  }
  for app in ["/Applications/\(appName).app", home.path + "/Applications/\(appName).app"] {
    if let clone = appClone(app) { candidates.append(clone) }
  }
  return candidates.first(where: isOurClone) ?? home.appendingPathComponent(appName)
}

func isAppleSilicon() -> Bool {
  var value: Int32 = 0
  var size = MemoryLayout<Int32>.size
  return sysctlbyname("hw.optional.arm64", &value, &size, nil, 0) == 0 && value == 1
}

func mayUseICloud(_ dir: URL) -> Bool {
  let path = dir.path + "/"
  return ["Desktop/", "Documents/", "Library/Mobile Documents/"].contains { path.hasPrefix(home.path + "/" + $0) }
}

func freeGB(_ dir: URL) -> Int? {
  var probe = dir
  while !FileManager.default.fileExists(atPath: probe.path) && probe.path != "/" { probe.deleteLastPathComponent() }
  guard let bytes = try? probe.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
  else { return nil }
  return Int(bytes / 1_073_741_824)
}

// MARK: - The script

// Runs Install-TNoteTaker.command and hands its output over line by line.
final class Engine {
  var onLine: (String) -> Void = { _ in }
  var onEvent: (String, [String]) -> Void = { _, _ in }
  var onExit: (Int32) -> Void = { _ in }

  private let process = Process()
  private let output = Pipe()
  private let input = Pipe()
  private var buffer: [UInt8] = []
  private var log: FileHandle?
  private var exitStatus: Int32?
  private var outputClosed = false
  private let ansi = try! NSRegularExpression(pattern: "\u{1B}\\[[0-9;?]*[ -/]*[@-~]")

  init(script: URL, folder: URL, askpass: URL?) {
    var env = environment
    env["TNT_SETUP_GUI"] = "1"
    env["TNT_SETUP_FOLDER"] = folder.path
    // Without it, the script says it can't ask for the password.
    if let askpass { env["SUDO_ASKPASS"] = askpass.path } else { env.removeValue(forKey: "SUDO_ASKPASS") }
    env.removeValue(forKey: "TNT_SETUP_GUI_TEST")
    env.removeValue(forKey: "TNT_SETUP_GUI_TEST_STOP")
    // Apps opened from Finder may have no language set, and some tools then print ? for ’.
    if env["LANG"] == nil { env["LANG"] = "en_US.UTF-8" }
    process.executableURL = URL(fileURLWithPath: "/bin/bash")
    process.arguments = [script.path]
    process.environment = env
    process.currentDirectoryURL = home
    process.standardOutput = output
    process.standardError = output
    process.standardInput = input
  }

  var isRunning: Bool { process.isRunning }

  func start() throws {
    try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: logFile.path, contents: nil)
    log = try? FileHandle(forWritingTo: logFile)
    output.fileHandleForReading.readabilityHandler = { [weak self] handle in
      let data = handle.availableData
      DispatchQueue.main.async { self?.receive(data) }
    }
    process.terminationHandler = { [weak self] process in
      DispatchQueue.main.async { self?.exited(process.terminationStatus) }
    }
    try process.run()
  }

  // The answer to the question the script is waiting on.
  func answer(_ text: String) {
    try? input.fileHandleForWriting.write(contentsOf: Data((text + "\n").utf8))
  }

  // Stops the script and everything it started (npm, curl, brew...). Its EXIT trap still
  // runs, so it lets go of its lock.
  func stop() {
    guard process.isRunning else { return }
    let pids = [process.processIdentifier] + descendants(of: process.processIdentifier)
    for pid in pids { kill(pid, SIGTERM) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
      for pid in pids where kill(pid, 0) == 0 { kill(pid, SIGKILL) }
    }
  }

  private func descendants(of root: pid_t) -> [pid_t] {
    let ps = Process()
    let pipe = Pipe()
    ps.executableURL = URL(fileURLWithPath: "/bin/ps")
    ps.arguments = ["-A", "-o", "pid=,ppid="]
    ps.standardOutput = pipe
    guard (try? ps.run()) != nil else { return [] }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    ps.waitUntilExit()
    var children: [pid_t: [pid_t]] = [:]
    for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
      let parts = line.split(separator: " ")
      if parts.count == 2, let pid = pid_t(parts[0]), let parent = pid_t(parts[1]) { children[parent, default: []].append(pid) }
    }
    var found: [pid_t] = []
    var queue = [root]
    while let next = queue.popLast() {
      for child in children[next] ?? [] {
        found.append(child)
        queue.append(child)
      }
    }
    return found
  }

  private func receive(_ data: Data) {
    // A read that was under way when the output was given up on.
    guard !outputClosed else { return }
    if data.isEmpty {
      output.fileHandleForReading.readabilityHandler = nil
      if !buffer.isEmpty { emit(buffer) }
      buffer = []
      outputClosed = true
      finishIfDone()
      return
    }
    log?.write(data)
    for byte in data {
      // Progress bars redraw a line with \r: each redraw counts as a line.
      if byte == 10 || byte == 13 {
        if !buffer.isEmpty { emit(buffer) }
        buffer = []
      } else {
        buffer.append(byte)
      }
    }
  }

  private func emit(_ bytes: [UInt8]) {
    var line = String(decoding: bytes, as: UTF8.self)
    line = ansi.stringByReplacingMatches(in: line, range: NSRange(line.startIndex..., in: line), withTemplate: "")
    if line.hasPrefix("::tnt ") {
      let fields = line.dropFirst(6).components(separatedBy: "\t")
      onEvent(fields[0], Array(fields.dropFirst()))
    } else {
      onLine(line)
    }
  }

  private func exited(_ status: Int32) {
    exitStatus = status
    finishIfDone()
    // Something the script started may still hold the output open (it outlived Stop, or
    // runs as root under sudo). Don't wait on it for long.
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
      guard let self, self.exitStatus != nil, !self.outputClosed else { return }
      self.output.fileHandleForReading.readabilityHandler = nil
      if !self.buffer.isEmpty { self.emit(self.buffer) }
      self.buffer = []
      self.outputClosed = true
      self.finishIfDone()
    }
  }

  // Both the exit and the end of the output, so no line is lost.
  private func finishIfDone() {
    guard let status = exitStatus, outputClosed else { return }
    exitStatus = nil
    try? log?.close()
    log = nil
    try? input.fileHandleForWriting.close()
    onExit(status)
  }
}

// sudo needs the Mac's password to install Homebrew, and there's no Terminal to type it in.
// So the script gets SUDO_ASKPASS: a small script sudo runs, which asks this app's window.
// They talk through two named pipes in a folder only this user can open: the askpass script
// writes sudo's prompt to `request`, then reads the answer from `reply` ("+" and the
// password, or "-" for Cancel). The password is never written to a file or the log.
final class PasswordBroker {
  let dir: URL
  var script: URL { dir.appendingPathComponent("askpass") }
  // Called on the main thread; call back with the password, or nil for Cancel.
  var onRequest: (_ prompt: String, _ reply: @escaping (String?) -> Void) -> Void = { $1(nil) }

  init?() {
    dir = FileManager.default.temporaryDirectory.appendingPathComponent("TNoteTaker-setup-\(getpid())-\(UUID().uuidString.prefix(8))")
    let askpass = """
      #!/bin/sh
      # Written by Install TNoteTaker. sudo runs this for the Mac's password, and the
      # installer's window asks for it.
      dir=$(dirname "$0")
      printf '%s\\n' "${1:-Password:}" >"$dir/request" || exit 1
      IFS= read -r answer <"$dir/reply" || exit 1
      case $answer in
        +*) printf '%s\\n' "${answer#+}" ;;
        *) exit 1 ;;
      esac

      """
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
      try askpass.write(to: script, atomically: true, encoding: .utf8)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
    } catch {
      return nil
    }
    guard mkfifo(dir.appendingPathComponent("request").path, 0o600) == 0,
          mkfifo(dir.appendingPathComponent("reply").path, 0o600) == 0 else { return nil }
    Thread.detachNewThread { [weak self] in self?.listen() }
  }

  func remove() {
    try? FileManager.default.removeItem(at: dir)
  }

  // On its own thread: opening a named pipe waits until the other end opens it too.
  private func listen() {
    let request = dir.appendingPathComponent("request").path
    let reply = dir.appendingPathComponent("reply").path
    while true {
      guard let input = FileHandle(forReadingAtPath: request) else { return }
      let prompt = String(decoding: input.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      try? input.close()
      // Its askpass was stopped before it said anything.
      guard !prompt.isEmpty else { continue }
      let answered = DispatchSemaphore(value: 0)
      var password: String?
      DispatchQueue.main.async {
        self.onRequest(prompt) { answer in
          password = answer
          answered.signal()
        }
      }
      answered.wait()
      // Without waiting: if the askpass script was stopped meanwhile (Stop), nobody reads
      // the answer, and it's dropped.
      var fd: Int32 = -1
      for _ in 0..<20 {
        fd = open(reply, O_WRONLY | O_NONBLOCK)
        if fd >= 0 || errno != ENXIO { break }
        usleep(100_000)
      }
      if fd >= 0 {
        let bytes = Array(((password.map { "+" + $0 }) ?? "-").utf8) + [10]
        _ = bytes.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        close(fd)
      }
      password = nil
    }
  }
}

// MARK: - The window

func label(_ text: String, size: CGFloat = 13, weight: NSFont.Weight = .regular, color: NSColor = .labelColor) -> NSTextField {
  let field = NSTextField(wrappingLabelWithString: text)
  field.font = .systemFont(ofSize: size, weight: weight)
  field.textColor = color
  return field
}

func button(_ title: String, _ target: AnyObject, _ action: Selector, key: String = "") -> NSButton {
  let button = NSButton(title: title, target: target, action: action)
  button.bezelStyle = .rounded
  button.keyEquivalent = key
  return button
}

// A page: views stacked top to bottom, full width, with buttons at the bottom right.
func page(_ views: [NSView], buttons: [NSButton]) -> NSView {
  let container = NSView()
  let stack = NSStackView(views: views)
  stack.orientation = .vertical
  stack.alignment = .leading
  stack.spacing = 14
  let row = NSStackView(views: buttons)
  row.orientation = .horizontal
  row.spacing = 10
  for view in [stack, row] {
    view.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(view)
  }
  NSLayoutConstraint.activate([
    stack.topAnchor.constraint(equalTo: container.topAnchor, constant: 26),
    stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 32),
    stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -32),
    stack.bottomAnchor.constraint(lessThanOrEqualTo: row.topAnchor, constant: -16),
    row.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -24),
    row.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -20),
  ])
  for view in views { view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
  return container
}

final class Installer: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var window: NSWindow!
  var folder = defaultFolder()
  let script = Bundle.main.url(forResource: "Install-TNoteTaker", withExtension: "command")
  var passwords: PasswordBroker?
  var engine: Engine?

  // What the script said during this run.
  var warnings: [String] = []
  var failMessage: String?
  var appPath: String?
  var appAlreadyOpen = false
  var finished = false
  var stoppedByUser = false
  // The password sheet on screen, and what's waiting for its answer.
  var passwordSheet: NSAlert?
  var passwordReply: ((String?) -> Void)?
  var passwordWasWrong = false
  // Quit once the script has stopped: after closing the window, or after Quit (which then
  // waits for the answer to applicationShouldTerminate).
  var quitWhenStopped = false
  var terminatePending = false
  var answers: [String] = []

  // Parts of the pages that change.
  var folderField = NSTextField(labelWithString: "")
  var stepLabel = label("Getting ready…", size: 14, weight: .medium)
  var statusLabel = NSTextField(labelWithString: "")
  let progress = NSProgressIndicator()
  var codeBox = NSBox()
  var codeLabel = NSTextField(labelWithString: "")
  var detailsButton: NSButton!
  let detailsScroll = NSTextView.scrollableTextView()
  var details: NSTextView { detailsScroll.documentView as! NSTextView }
  var stopButton: NSButton!

  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenu()
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 620, height: 500), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
    window.title = "Install \(appName)"
    window.delegate = self
    window.isReleasedWhenClosed = false
    buildProgressParts()

    let arguments = CommandLine.arguments
    if let flag = arguments.firstIndex(of: "--snapshot"), flag + 1 < arguments.count {
      snapshot(into: URL(fileURLWithPath: arguments[flag + 1]))
      NSApp.terminate(nil)
      return
    }

    showWelcome()
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if testing { startInstalling() }
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    guard let engine, engine.isRunning else { return .terminateNow }
    guard confirmStop() else { return .terminateCancel }
    // It may have finished while the question was up.
    guard self.engine?.isRunning == true else { return .terminateNow }
    terminatePending = true
    stop()
    return .terminateLater
  }

  func applicationWillTerminate(_ notification: Notification) {
    passwords?.remove()
  }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard let engine, engine.isRunning else { return true }
    guard confirmStop() else { return false }
    guard self.engine?.isRunning == true else { return true }
    quitWhenStopped = true
    stop()
    return false
  }

  func buildMenu() {
    let menu = NSMenu()
    let appItem = NSMenuItem()
    appItem.submenu = NSMenu()
    appItem.submenu?.addItem(withTitle: "Quit Install \(appName)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let editItem = NSMenuItem()
    editItem.submenu = NSMenu(title: "Edit")
    editItem.submenu?.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editItem.submenu?.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    menu.addItem(appItem)
    menu.addItem(editItem)
    NSApp.mainMenu = menu
  }

  func show(_ view: NSView) {
    window.contentView = view
  }

  // MARK: Welcome

  func showWelcome() {
    var notes: [NSView] = []
    if !isAppleSilicon() && !["/usr/local/bin/brew", "/opt/homebrew/bin/brew"].contains(where: FileManager.default.isExecutableFile) {
      notes.append(label("This Mac has an Intel chip, and Homebrew, which installs what \(appName) needs on a Mac, no longer installs on Intel Macs. Unless this Mac already has those tools, setup stops early. \(appName) works on Macs with Apple silicon and on Windows PCs.", color: .systemOrange))
    }
    folderField.stringValue = folder.path
    folderField.lineBreakMode = .byTruncatingMiddle
    folderField.font = .systemFont(ofSize: 13, weight: .medium)
    folderField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let change = button("Change…", self, #selector(chooseFolder))
    let folderRow = NSStackView(views: [folderField, change])
    folderRow.orientation = .horizontal
    show(page([
      label("Install \(appName)", size: 22, weight: .semibold),
      label("This installs the latest version of \(appName). It gets the code from GitHub, installs what \(appName) needs, and puts it in Applications. It downloads up to 1–2 GB, which can take 10–30 minutes."),
      label("You'll need:\n•  a GitHub account that \(owner) has added to \(appName) (its code is private)\n•  this Mac's password, if Homebrew isn't installed yet"),
      label("\(appName) goes in this folder and runs from there, so leave the folder where it is:", color: .secondaryLabelColor),
      folderRow,
    ] + notes, buttons: [
      button("Quit", NSApp, #selector(NSApplication.terminate(_:)), key: "\u{1b}"),
      button("Install", self, #selector(install), key: "\r"),
    ]))
  }

  @objc func chooseFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.prompt = "Choose"
    panel.message = "Pick where to put \(appName). Setup makes a \(appName) folder inside the folder you pick."
    panel.directoryURL = folder.deletingLastPathComponent()
    panel.beginSheetModal(for: window) { response in
      guard response == .OK, let picked = panel.url else { return }
      // Picking the TNoteTaker folder itself works too.
      self.folder = isOurClone(picked) ? picked : picked.appendingPathComponent(appName)
      self.folderField.stringValue = self.folder.path
    }
  }

  @objc func install() {
    guard folderIsFine() else { return }
    startInstalling()
  }

  func folderIsFine() -> Bool {
    if !isUsable(folder) {
      inform("\(folder.path) already has other files in it, so \(appName) can't go there.", "Pick an empty folder, or the \(appName) folder from before.")
      return false
    }
    if mayUseICloud(folder),
       !confirm("\(folder.path) may sync to iCloud.", "That would upload about 1–2 GB, and syncing can break git. Use this folder anyway?", yes: "Use It Anyway") {
      return false
    }
    if let free = freeGB(folder), free < neededGB,
       !confirm("Only \(free) GB is free on that drive.", "Setup needs about \(neededGB) GB. Use this folder anyway?", yes: "Use It Anyway") {
      return false
    }
    return true
  }

  // MARK: Installing

  func buildProgressParts() {
    progress.style = .bar
    progress.isIndeterminate = false
    progress.minValue = 0
    progress.maxValue = 1
    statusLabel.textColor = .secondaryLabelColor
    statusLabel.lineBreakMode = .byTruncatingTail
    statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    codeLabel.font = .monospacedSystemFont(ofSize: 30, weight: .semibold)
    codeLabel.isSelectable = true
    let codeRow = NSStackView(views: [
      codeLabel,
      button("Copy Code", self, #selector(copyCode)),
      button("Open GitHub", self, #selector(openGitHub)),
    ])
    codeRow.orientation = .horizontal
    codeRow.spacing = 10
    let codeStack = NSStackView(views: [
      label("Sign in to GitHub", weight: .semibold),
      label("Click Open GitHub, sign in, and enter this code. It's copied, so you can paste it."),
      codeRow,
    ])
    codeStack.orientation = .vertical
    codeStack.alignment = .leading
    codeStack.spacing = 8
    codeBox.boxType = .custom
    codeBox.cornerRadius = 8
    codeBox.borderColor = .separatorColor
    codeBox.fillColor = .controlBackgroundColor
    codeBox.titlePosition = .noTitle
    codeStack.translatesAutoresizingMaskIntoConstraints = false
    codeBox.contentView?.addSubview(codeStack)
    if let content = codeBox.contentView {
      NSLayoutConstraint.activate([
        codeStack.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
        codeStack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -12),
        codeStack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
        codeStack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
      ])
    }
    codeBox.isHidden = true

    details.isEditable = false
    details.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
    details.textContainerInset = NSSize(width: 4, height: 4)
    detailsScroll.borderType = .bezelBorder
    detailsScroll.heightAnchor.constraint(equalToConstant: 170).isActive = true
    detailsScroll.isHidden = true
    detailsButton = NSButton(title: "Show details", target: self, action: #selector(toggleDetails))
    detailsButton.bezelStyle = .disclosure
    detailsButton.setButtonType(.pushOnPushOff)
    detailsButton.title = ""
    stopButton = button("Stop", self, #selector(stopClicked))
  }

  func startInstalling() {
    guard let script else {
      failMessage = "The installer script is missing from this app. Download TNoteTaker-Setup again."
      showFinished(status: 1)
      return
    }
    warnings = []
    failMessage = nil
    appPath = nil
    appAlreadyOpen = false
    finished = false
    passwordWasWrong = false
    stoppedByUser = false
    details.string = ""
    stepLabel.stringValue = "Getting ready…"
    statusLabel.stringValue = ""
    progress.doubleValue = 0
    codeBox.isHidden = true
    stopButton.isEnabled = true

    let detailsRow = NSStackView(views: [detailsButton, label("Details", color: .secondaryLabelColor)])
    detailsRow.orientation = .horizontal
    detailsRow.spacing = 4
    show(page([
      label("Installing \(appName)", size: 22, weight: .semibold),
      stepLabel, progress, statusLabel, codeBox, detailsRow, detailsScroll,
    ], buttons: [stopButton]))

    if passwords == nil {
      passwords = PasswordBroker()
      passwords?.onRequest = { [weak self] prompt, reply in self?.askPassword(reply: reply) ?? reply(nil) }
    }
    let engine = Engine(script: script, folder: folder, askpass: passwords?.script)
    engine.onLine = { [weak self] in self?.add(line: $0) }
    engine.onEvent = { [weak self] in self?.handle($0, $1) }
    engine.onExit = { [weak self] in self?.showFinished(status: $0) }
    self.engine = engine
    do {
      try engine.start()
      if testing, let seconds = Double(environment["TNT_SETUP_GUI_TEST_STOP"] ?? "") {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in self?.stop() }
      }
    } catch {
      self.engine = nil
      failMessage = "Couldn't start the installer script: \(error.localizedDescription)"
      showFinished(status: 1)
    }
  }

  func add(line: String) {
    let text = line.trimmingCharacters(in: .whitespaces)
    guard !text.isEmpty else { return }
    // sudo says this before it asks again.
    if text.contains("Sorry, try again") { passwordWasWrong = true }
    statusLabel.stringValue = text
    let atBottom = details.visibleRect.maxY >= details.bounds.maxY - 4
    details.textStorage?.append(NSAttributedString(string: line + "\n", attributes: [
      .font: details.font!, .foregroundColor: NSColor.textColor,
    ]))
    if atBottom { details.scrollToEndOfDocument(nil) }
  }

  func handle(_ kind: String, _ fields: [String]) {
    switch kind {
    case "step":
      guard fields.count >= 3, let number = Double(fields[0]), let count = Double(fields[1]), count > 0 else { return }
      stepLabel.stringValue = "Step \(fields[0]) of \(fields[1]): \(fields[2])"
      progress.doubleValue = (number - 1) / count
      codeBox.isHidden = true
    case "warn":
      if let text = fields.first { warnings.append(text) }
    case "fail":
      failMessage = fields.first
    case "ask":
      guard let question = fields.first else { return }
      ask(question, options: fields.dropFirst().map { option in
        let parts = option.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        return (String(parts[0]), parts.count > 1 ? String(parts[1]) : "")
      })
    case "code":
      guard let code = fields.first else { return }
      codeLabel.stringValue = code
      codeBox.isHidden = false
      copyCode()
      NSApp.requestUserAttention(.criticalRequest)
    case "app":
      appPath = fields.first
    case "running":
      appAlreadyOpen = true
    case "done":
      finished = true
    default:
      // From a newer script than this app: nothing to show.
      break
    }
  }

  func ask(_ question: String, options: [(label: String, answer: String)]) {
    let options = options.isEmpty ? [(label: "OK", answer: "")] : options
    if testing {
      answers.append("\(question) -> \(options[0].label)")
      engine?.answer(options[0].answer)
      return
    }
    let alert = NSAlert()
    alert.messageText = "\(appName) Setup"
    alert.informativeText = question
    for (index, option) in options.enumerated() {
      let button = alert.addButton(withTitle: option.label)
      // The first button keeps Return.
      if index > 0 && ["No", "Stop"].contains(option.label) { button.keyEquivalent = "\u{1b}" }
    }
    NSApp.requestUserAttention(.criticalRequest)
    window.deminiaturize(nil)
    alert.beginSheetModal(for: window) { response in
      let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
      self.engine?.answer(options[max(0, min(index, options.count - 1))].answer)
    }
  }

  func askPassword(reply: @escaping (String?) -> Void) {
    if testing {
      answers.append("password -> Cancel")
      reply(nil)
      return
    }
    let alert = NSAlert()
    alert.messageText = passwordWasWrong ? "That password didn't work. Type it again." : passwordTitle
    passwordWasWrong = false
    alert.informativeText = passwordText
    let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
    alert.accessoryView = field
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    alert.window.initialFirstResponder = field
    passwordSheet = alert
    passwordReply = reply
    NSApp.requestUserAttention(.criticalRequest)
    window.deminiaturize(nil)
    NSApp.activate(ignoringOtherApps: true)
    alert.beginSheetModal(for: window) { response in
      // Already answered: the script ended while it was up.
      if self.passwordSheet === alert {
        // This sheet is ending already, so answerPassword mustn't end it again.
        self.passwordSheet = nil
        self.answerPassword(response == .alertFirstButtonReturn ? field.stringValue : nil)
      }
      field.stringValue = ""
    }
  }

  // Each request gets one answer, from the sheet or from the script ending first.
  func answerPassword(_ password: String?) {
    let sheet = passwordSheet
    let reply = passwordReply
    passwordSheet = nil
    passwordReply = nil
    if let sheet, sheet.window.sheetParent != nil { window.endSheet(sheet.window) }
    reply?(password)
  }

  @objc func copyCode() {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(codeLabel.stringValue, forType: .string)
  }

  @objc func openGitHub() {
    NSWorkspace.shared.open(deviceURL)
  }

  @objc func toggleDetails() {
    detailsScroll.isHidden = detailsButton.state != .on
    if !detailsScroll.isHidden { details.scrollToEndOfDocument(nil) }
  }

  @objc func stopClicked() {
    guard confirmStop() else { return }
    stop()
  }

  func stop() {
    stoppedByUser = true
    stopButton.isEnabled = false
    stepLabel.stringValue = "Stopping…"
    engine?.stop()
  }

  func confirmStop() -> Bool {
    confirm("Stop installing \(appName)?", "You can open this installer again later. It picks up where it stopped.", yes: "Stop", no: "Keep Installing")
  }

  // MARK: Finished

  func showFinished(status: Int32) {
    engine = nil
    // A password sheet nobody needs any more (the script was stopped while it was up).
    answerPassword(nil)
    if terminatePending {
      NSApp.reply(toApplicationShouldTerminate: true)
      return
    }
    if quitWhenStopped {
      NSApp.terminate(nil)
      return
    }
    // Only the script's "done" counts: an exit code alone can be 0 by mistake.
    if status == 0 && finished {
      showSuccess()
    } else {
      showFailure(status: status)
    }
    if testing { report(status: status) }
  }

  func showSuccess() {
    var views: [NSView] = [
      label("\(appName) is installed", size: 22, weight: .semibold),
      label("\(appName) runs from \(folder.path). Don't move or delete that folder."),
      label("It keeps itself up to date: when \u{201C}Update available\u{201D} shows in the top-right corner, click it, then confirm."),
      label("The first time you press Record, macOS asks to let it use the microphone. Click Allow."),
    ]
    if appAlreadyOpen {
      views.append(label("\(appName) is already open. Quit it (⌘Q) and open it again to use this version.", weight: .medium))
    }
    if !warnings.isEmpty {
      views.append(label("Check these:\n" + warnings.map { "•  " + $0 }.joined(separator: "\n"), color: .systemOrange))
    }
    var buttons = [button("Quit", NSApp, #selector(NSApplication.terminate(_:)), key: "\u{1b}")]
    if appPath != nil && !appAlreadyOpen { buttons.append(button("Open \(appName)", self, #selector(openApp), key: "\r")) }
    progress.doubleValue = 1
    show(page(views, buttons: buttons))
  }

  func showFailure(status: Int32) {
    let reason: String
    if stoppedByUser {
      reason = "You stopped setup."
    } else if let failMessage {
      reason = failMessage
    } else if status == 0 {
      reason = "The installer script stopped before it finished."
    } else {
      reason = "The installer script stopped (exit code \(status))."
    }
    show(page([
      label("Setup stopped", size: 22, weight: .semibold),
      label(reason),
      label("Click Try Again to carry on. It picks up where it left off.", color: .secondaryLabelColor),
    ], buttons: [
      button("Show Log", self, #selector(showLog)),
      button("Quit", NSApp, #selector(NSApplication.terminate(_:)), key: "\u{1b}"),
      button("Try Again", self, #selector(install), key: "\r"),
    ]))
  }

  @objc func openApp() {
    guard let appPath else { return }
    NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: appPath), configuration: NSWorkspace.OpenConfiguration()) { _, _ in
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  @objc func showLog() {
    NSWorkspace.shared.open(logFile)
  }

  // MARK: Dialogs

  func inform(_ message: String, _ detail: String) {
    let alert = NSAlert()
    alert.messageText = message
    alert.informativeText = detail
    alert.runModal()
  }

  func confirm(_ message: String, _ detail: String, yes: String, no: String = "Cancel") -> Bool {
    let alert = NSAlert()
    alert.messageText = message
    alert.informativeText = detail
    alert.addButton(withTitle: no)
    alert.addButton(withTitle: yes)
    return alert.runModal() == .alertSecondButtonReturn
  }

  // MARK: Tests

  func report(status: Int32) {
    func orNull(_ text: String?) -> Any { if let text { return text } else { return NSNull() } }
    let result: [String: Any] = [
      "status": Int(status),
      "failMessage": orNull(failMessage),
      "warnings": warnings,
      "appPath": orNull(appPath),
      "appAlreadyOpen": appAlreadyOpen,
      "finished": finished,
      "stoppedByUser": stoppedByUser,
      "answers": answers,
      "step": stepLabel.stringValue,
      "log": logFile.path,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data("\n".utf8))
    }
    passwords?.remove()
    exit(status)
  }

  func snapshot(into dir: URL) {
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    // The whole window, frame and background included (the content view alone has no
    // background, so text drawn for dark mode would vanish).
    func save(_ name: String, _ shown: NSWindow? = nil) {
      let shown = shown ?? window!
      guard let content = shown.contentView, let view = content.superview else { return }
      view.layoutSubtreeIfNeeded()
      view.display()
      guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
      view.cacheDisplay(in: view.bounds, to: rep)
      try? rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent(name + ".png"))
    }
    window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
    window.orderFront(nil)

    showWelcome()
    save("1-welcome")

    let sample = ["[5/8] GitHub", "  Sign in to GitHub in your browser with the one-time code the window shows.", "! First copy your one-time code: 2B43-D990"]
    show(page([label("Installing \(appName)", size: 22, weight: .semibold), stepLabel, progress, statusLabel, codeBox,
               NSStackView(views: [detailsButton, label("Details", color: .secondaryLabelColor)]), detailsScroll], buttons: [stopButton]))
    for line in sample { add(line: line) }
    handle("step", ["5", "8", "GitHub"])
    handle("code", ["2B43-D990"])
    detailsButton.state = .on
    toggleDetails()
    save("2-installing")

    finished = true
    warnings = ["This Mac has an Intel chip, so Whisper runs slowly here and the text falls behind a live lecture."]
    appPath = "/Applications/TNoteTaker.app"
    showSuccess()
    save("3-installed")

    failMessage = "The GitHub account someone doesn't have access to daojohnny39/TNoteTaker yet."
    showFailure(status: 1)
    save("4-stopped")

    let alert = NSAlert()
    alert.messageText = "\(appName) Setup"
    alert.informativeText = "The copy at \(folder.path) follows the test branch, not main (the latest version). Switch it to main? Commits on the test branch stay in the copy."
    alert.addButton(withTitle: "No")
    alert.addButton(withTitle: "Yes")
    alert.layout()
    save("5-question", alert.window)

    let password = NSAlert()
    password.messageText = passwordTitle
    password.informativeText = passwordText
    password.accessoryView = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
    password.addButton(withTitle: "OK")
    password.addButton(withTitle: "Cancel")
    password.layout()
    save("6-password", password.window)
  }
}

let app = NSApplication.shared
let installer = Installer()
app.delegate = installer
app.setActivationPolicy(.regular)
app.run()
