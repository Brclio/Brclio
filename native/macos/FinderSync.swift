import AppKit
import FinderSync
import Foundation
import OSLog

/// Finder only supplies URLs. The containing application handles clipboard
/// formatting, directory resolution and terminal sessions.
final class FinderSync: FIFinderSync {
    enum Action: String {
        case copyPath = "copy-path"
        case openTerminal = "open-terminal"
    }

    private static let logger = Logger(subsystem: "com.brclio.toolbox.finder-sync", category: "copy")
    private static let maximumPathCount = 1_000
    private static let maximumPayloadBytes = 128 * 1_024
    private var selections: [Int: (action: Action, paths: [String])] = [:]
    private var nextSelection = 0

    override init() {
        super.init()
        // Register Finder UI coverage. This extension never enumerates folders,
        // reads file contents, creates badges, or handles observation callbacks.
        FIFinderSyncController.default().directoryURLs = [URL(fileURLWithPath: "/", isDirectory: true)]
    }

    override var toolbarItemName: String { "复制路径 · Brclio 方寸" }

    override var toolbarItemToolTip: String {
        "复制选中项目或当前文件夹的路径"
    }

    override var toolbarItemImage: NSImage {
        let image = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: toolbarItemName)
            ?? NSImage(named: NSImage.multipleDocumentsName)!
        image.isTemplate = true
        return image
    }

    override func menu(for menuKind: FIMenuKind) -> NSMenu? {
        let controller = FIFinderSyncController.default()
        let selected = controller.selectedItemURLs() ?? []
        let target = controller.targetedURL()
        let menu = NSMenu(title: "Brclio 方寸")
        for action in [Action.copyPath, .openTerminal] {
            guard let paths = Self.selectedPaths(for: menuKind, selected: selected, target: target, action: action) else { continue }
            let title = action == .copyPath ? "复制路径 · Brclio 方寸" : "启动终端 · Brclio 方寸"
            let item = NSMenuItem(title: title, action: #selector(performAction(_:)), keyEquivalent: "")
            item.target = self
            // Finder forwards the tag through its remote menu, but discards an
            // arbitrary representedObject. Keep each action and selection together.
            nextSelection = nextSelection == Int.max ? 1 : nextSelection + 1
            item.tag = nextSelection
            selections[nextSelection] = (action, paths)
            if selections.count > 32, let oldest = selections.keys.min() {
                selections.removeValue(forKey: oldest)
            }
            menu.addItem(item)
        }
        if menu.items.isEmpty {
            guard menuKind == .toolbarItemMenu else { return nil }
            // Finder can show the toolbar outside the extension's managed
            // locations. Keep the button informative without copying stale data.
            menu.autoenablesItems = false
            let title = selected.isEmpty && target == nil ? "请先选择文件或文件夹" : "当前选择无法复制路径，请调整选择"
            let unavailable = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            unavailable.isEnabled = false
            menu.addItem(unavailable)
        }
        return menu
    }

    static func selectedPaths(for menuKind: FIMenuKind, selected: [URL], target: URL?, action: Action = .copyPath) -> [String]? {
        let urls: [URL]
        switch menuKind {
        case .contextualMenuForContainer, .contextualMenuForSidebar:
            // A background click uses the displayed folder, even when Finder
            // still has selected items from an earlier click.
            urls = target.map { [$0] } ?? []
        case .contextualMenuForItems, .toolbarItemMenu:
            guard menuKind != .toolbarItemMenu || action == .copyPath else { return nil }
            // The toolbar acts on the current selection, or the displayed
            // folder, if Finder supplies it, using the same URL handoff.
            urls = selected.isEmpty ? target.map { [$0] } ?? [] : selected
        default:
            return nil
        }

        return paths(from: action == .openTerminal ? Array(urls.prefix(1)) : urls)
    }

    @objc private func performAction(_ sender: NSMenuItem) {
        guard let selection = selections.removeValue(forKey: sender.tag),
              let commandURL = Self.commandURL(for: selection.paths, action: selection.action) else {
            Self.logger.error("Invalid Finder selection")
            return
        }
        guard let applicationURL = Self.containingApplicationURL() else {
            Self.logger.error("Containing application unavailable")
            return
        }

        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        // Reuse a capable running copy of Brclio even after an app move/update,
        // so a second disk copy cannot lose the URL at Electron's instance lock.
        configuration.allowsRunningApplicationSubstitution = true
        configuration.createsNewApplicationInstance = false
        configuration.promptsUserIfNeeded = false
        // Sandbox callers cannot pass launch arguments. A targeted URL event
        // works with a running or closed container without a shared file store.
        NSWorkspace.shared.open([commandURL], withApplicationAt: applicationURL, configuration: configuration) { _, error in
            if let error = error {
                let failure = error as NSError
                Self.logger.error("Containing application launch failed: \(failure.domain, privacy: .public) (\(failure.code))")
            }
        }
    }

    private static func paths(from urls: [URL]) -> [String]? {
        guard !urls.isEmpty, urls.count <= maximumPathCount,
              urls.allSatisfy({ $0.isFileURL }) else { return nil }
        let paths = urls.map(\.path)
        return commandURL(for: paths) == nil ? nil : paths
    }

    static func commandURL(for paths: [String], action: Action = .copyPath) -> URL? {
        guard !paths.isEmpty, paths.count <= maximumPathCount,
              action != .openTerminal || paths.count == 1,
              paths.allSatisfy({ $0.hasPrefix("/") && !$0.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) }),
              let json = try? JSONSerialization.data(withJSONObject: paths, options: [.withoutEscapingSlashes]),
              json.count <= maximumPayloadBytes else { return nil }
        let payload = json.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        var components = URLComponents()
        components.scheme = "brclio"
        components.host = action.rawValue
        components.queryItems = [URLQueryItem(name: "payload", value: payload)]
        return components.url
    }

    private static func containingApplicationURL() -> URL? {
        let extensionURL = Bundle.main.bundleURL
        guard extensionURL.pathExtension == "appex" else { return nil }
        let applicationURL = extensionURL.deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        guard applicationURL.pathExtension == "app",
              Bundle(url: applicationURL)?.bundleIdentifier == "com.brclio.toolbox" else { return nil }
        return applicationURL
    }
}
