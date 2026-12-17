import Foundation
import MarkdownUI

enum ChatMarkdown {
    private static let punctuationBeforeEmphasisEnd = try! NSRegularExpression(
        pattern: #"([。！？：；，、）》】」』…])([*][*])"#
    )

    static func content(_ source: String) -> MarkdownContent {
        MarkdownContent(normalized(source))
    }

    static func normalized(_ source: String) -> String {
        let lines = source.components(separatedBy: .newlines)
        var inFence = false
        let normalizedLines = lines.map { line -> String in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inFence.toggle()
                return line
            }
            guard !inFence else { return line }
            let range = NSRange(line.startIndex..., in: line)
            return punctuationBeforeEmphasisEnd.stringByReplacingMatches(
                in: line,
                range: range,
                withTemplate: "$2$1"
            )
        }
        return normalizedLines.joined(separator: "\n")
    }
}
