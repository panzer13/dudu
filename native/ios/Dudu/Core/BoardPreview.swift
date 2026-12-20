import Foundation
import MarkdownUI

/// The homepage keeps one plain line, never Markdown source or image file paths.
enum BoardMessagePreview {
    private static let images = try! NSRegularExpression(
        pattern: #"!\[(?:\\.|[^\]\\])*\](?:\((?:\\.|[^()\\]|\([^)]*\))*(?:\)|$)|\[[^\]]*\])?"#
    )
    private static let htmlImages = try! NSRegularExpression(pattern: #"(?i)<img\b[^>]*(?:>|$)"#)

    static func text(_ source: String) -> String {
        let placeholder = "［\(L10n.text("图片"))］"
        var value = source
        for expression in [images, htmlImages] {
            value = expression.stringByReplacingMatches(
                in: value, range: NSRange(value.startIndex..., in: value),
                withTemplate: NSRegularExpression.escapedTemplate(for: placeholder)
            )
        }
        return GroupChat.plain(ChatMarkdown.content(value).renderPlainText())
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

/// Both network answers and retained snapshots are prepared away from the UI thread.
actor BoardPreviewPreparation {
    private var cached: [String: String] = [:]

    func apply(_ patches: [BoardRowPatch], to held: [BoardConversation]) throws -> [BoardConversation] {
        guard !patches.isEmpty else { throw DuduFailure.protocolError }
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        var rows = held
        for patch in patches {
            rows = try patch.apply(to: rows, id: { $0.id }) { previous, fields in
                let base = try previous.map { try decoder.decode(JSONValue.self, from: encoder.encode($0)) }
                let value = BoardRowPatch.merge(fields, into: base)
                return try decoder.decode(BoardConversation.self, from: encoder.encode(value))
            }
        }
        return rows
    }

    func prepare(_ rows: [BoardConversation], pins: [String]? = nil, sortByRecency: Bool = false) -> [BoardConversation] {
        let pinned = pins.map(Set.init)
        let prepared = rows.map { row in
            var row = row
            row.projectMessages()
            if let pinned { row.pinned = pinned.contains(row.id) }
            let raw = row.preview
            if let value = cached[raw] {
                row.preview = value
            } else {
                let value = BoardMessagePreview.text(raw)
                if cached.count >= 512 { cached.removeAll(keepingCapacity: true) }
                cached[raw] = value
                row.preview = value
            }
            return row
        }
        guard sortByRecency else { return prepared }
        func time(_ row: BoardConversation) -> Double {
            row.receivedAt > 0 ? row.receivedAt : row.issue?.createdAt ?? 0
        }
        return prepared.sorted { left, right in
            let lhs = time(left), rhs = time(right)
            return lhs != rhs ? lhs > rhs : left.id < right.id
        }
    }
}
