import FinderSync
import Foundation

@main
enum FinderSyncTests {
    private static func checkCommand(_ paths: [String], action: FinderSync.Action, host: String) throws {
        let url = try require(FinderSync.commandURL(for: paths, action: action), "valid selection")
        let components = try require(URLComponents(url: url, resolvingAgainstBaseURL: false), "URL components")
        precondition(components.scheme == "brclio" && components.host == host)
        precondition(components.queryItems?.count == 1 && components.queryItems?.first?.name == "payload")
        let payload = try require(components.queryItems?.first?.value, "payload")
        precondition(payload.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil)
        var base64 = payload.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        let decoded = try require(Data(base64Encoded: base64), "base64url decoding")
        let roundtrip = try JSONSerialization.jsonObject(with: decoded) as? [String]
        precondition(roundtrip == paths)
    }

    static func main() throws {
        let paths = ["/Users/test/中文 空格/one.txt", "/Volumes/Test/O'Reilly \"file\";$(touch x)&.txt", "/Applications/Brclio.app"]
        try checkCommand(paths, action: .copyPath, host: "copy-path")
        precondition(FinderSync.commandURL(for: ["/家庭👨‍👩‍👧.txt"]) != nil)
        precondition(FinderSync.commandURL(for: []) == nil)
        precondition(FinderSync.commandURL(for: ["relative/path"]) == nil)
        precondition(FinderSync.commandURL(for: ["/line\nbreak"]) == nil)
        precondition(FinderSync.commandURL(for: ["/nul\u{0000}"]) == nil)
        precondition(FinderSync.commandURL(for: ["/del\u{007F}"]) == nil)
        precondition(FinderSync.commandURL(for: ["/c1\u{0085}"]) == nil)
        precondition(FinderSync.commandURL(for: Array(repeating: "/x", count: 1_000)) != nil)
        precondition(FinderSync.commandURL(for: Array(repeating: "/x", count: 1_001)) == nil)
        precondition(FinderSync.commandURL(for: ["/" + String(repeating: "x", count: 128 * 1_024)]) == nil)

        let selected = paths.prefix(2).map { URL(fileURLWithPath: $0) }
        let target = URL(fileURLWithPath: "/Users/test/folder", isDirectory: true)
        precondition(FinderSync.selectedPaths(for: .contextualMenuForContainer, selected: selected, target: target) == [target.path])
        precondition(FinderSync.selectedPaths(for: .contextualMenuForSidebar, selected: selected, target: target) == [target.path])
        precondition(FinderSync.selectedPaths(for: .contextualMenuForItems, selected: selected, target: target) == Array(paths.prefix(2)))
        precondition(FinderSync.selectedPaths(for: .contextualMenuForItems, selected: [], target: target) == [target.path])
        precondition(FinderSync.selectedPaths(for: .contextualMenuForItems, selected: [], target: nil) == nil)
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: selected, target: target) == Array(paths.prefix(2)))
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [selected[0]], target: nil) == [paths[0]])
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [], target: target) == [target.path])
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [], target: nil) == nil)
        let nonFileURL = URL(string: "https://example.com/file")!
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [nonFileURL], target: target) == nil)
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [], target: nonFileURL) == nil)
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: Array(repeating: selected[0], count: 1_001), target: target) == nil)
        let oversizedURL = URL(fileURLWithPath: "/" + String(repeating: "x", count: 128 * 1_024))
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [oversizedURL], target: target) == nil)
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: [URL(fileURLWithPath: "/line\nbreak")], target: target) == nil)
        precondition(FinderSync.selectedPaths(for: .contextualMenuForItems, selected: [URL(string: "https://example.com/file")!], target: target) == nil)
        let desktop = URL(fileURLWithPath: "/Users/test/Desktop", isDirectory: true)
        let folder = URL(fileURLWithPath: "/Volumes/中文 👨‍👩‍👧/文件夹", isDirectory: true)
        for (kind, items, location, expected) in [
            (FIMenuKind.contextualMenuForItems, selected, target, paths[0]),
            (.contextualMenuForItems, [selected[1]], target, paths[1]),
            (.contextualMenuForItems, [folder], target, folder.path),
            (.contextualMenuForContainer, selected, target, target.path),
            (.contextualMenuForContainer, [], desktop, desktop.path),
            (.contextualMenuForSidebar, selected, folder, folder.path),
        ] {
            let actual = try require(FinderSync.selectedPaths(for: kind, selected: items, target: location,
                                                             action: .openTerminal), "terminal selection")
            precondition(actual == [expected])
            try checkCommand(actual, action: .openTerminal, host: "open-terminal")
        }
        precondition(FinderSync.selectedPaths(for: .toolbarItemMenu, selected: selected, target: target, action: .openTerminal) == nil)
        precondition(FinderSync.selectedPaths(for: .contextualMenuForContainer, selected: selected, target: nil, action: .openTerminal) == nil)
        precondition(FinderSync.selectedPaths(for: .contextualMenuForItems, selected: [nonFileURL], target: target, action: .openTerminal) == nil)
        for invalid in [[], paths, ["relative"], ["/line\nbreak"]] {
            precondition(FinderSync.commandURL(for: invalid, action: .openTerminal) == nil)
        }
        print("PASS: native Finder copy and terminal selections, exact Unicode/shell-text URL roundtrip, limits and invalid input")
    }

    private static func require<T>(_ value: T?, _ label: String) throws -> T {
        guard let value = value else { throw NSError(domain: "BrclioFinderSyncTests", code: 1, userInfo: [NSLocalizedDescriptionKey: label]) }
        return value
    }
}
