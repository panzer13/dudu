import SwiftUI
import UIKit

func shouldRetryConversationChangeRead(_ error: Error) -> Bool {
    guard let failure = error as? DuduFailure, failure == .remote("NOT_FOUND") else { return true }
    return false
}

struct ConversationAccess {
    let target: DraftTarget
    let connected: Bool
    var isCurrent: @MainActor () -> Bool
    var request: @MainActor (String, [String: JSONValue]) async throws -> JSONValue
    var loadImage: @MainActor (TranscriptAttachment, DraftTarget, Bool) async -> PreparedPhotoImage?
    var downloadVideo: @MainActor ([String: JSONValue]) async throws -> URL = { _ in throw DuduFailure.remote("UNSUPPORTED") }
    var loadVideoCover: @MainActor ([String: JSONValue], ConversationVideoKey) async throws -> PreparedPhotoImage? = { _, _ in nil }
    var openVideo: @MainActor ([String: JSONValue]) async throws -> URL = { _ in throw DuduFailure.remote("UNSUPPORTED") }
    /// The connection came through Relay. Video and generic file reads require a direct connection.
    var isTextOnly = false
    var relayImages = false
    var allowsImages: Bool { !isTextOnly || relayImages }

    private static let json = DuduJSON()

    @MainActor func read<Value: Decodable & Sendable>(
        _ method: String, _ parameters: [String: JSONValue] = [:], as type: Value.Type = Value.self,
        shouldRetry: (Error) -> Bool = { _ in true }
    ) async throws -> Value {
        try await ReadRecovery.read(while: isCurrent, shouldRetry: shouldRetry) {
            do {
                let value = try await request(method, parameters)
                return try await Self.json.decode(type, from: value)
            }
            catch DuduFailure.switchedComputer {
                guard isCurrent() else { throw CancellationError() }
                throw DuduFailure.disconnected
            }
        }
    }
}

private struct ConversationAccessKey: EnvironmentKey {
    static let defaultValue: ConversationAccess? = nil
}

extension EnvironmentValues {
    var conversationAccess: ConversationAccess? {
        get { self[ConversationAccessKey.self] }
        set { self[ConversationAccessKey.self] = newValue }
    }
}

struct ConversationFailureView: View {
    var message: String? = nil
    var retry: (() -> Void)?

    var body: some View {
        if let retry {
            ListLoadFailure(message: message, retryIdentifier: "conversation.retry", onRetry: retry)
        } else if let message {
            Text(message)
                .font(.system(size: 15))
                .foregroundStyle(DuduStyle.muted)
                .frame(maxWidth: .infinity)
        }
    }
}

struct TurnNoticeView: View {
    let notice: TurnNotice
    @State private var expanded = false

    private var failure: String {
        switch notice.code {
        case "AUTH": return L10n.text("API 密钥无效")
        case "ACCOUNT_SIGNED_OUT": return L10n.text("任务已因退出 DeepSeek 登录而停止。")
        case "INTERRUPTED": return L10n.text("DSH 进程在本轮完成前退出（例如被强制结束、崩溃或关闭超时），重新启动后本轮已中止。未完成的工具调用结果未知。")
        case "ACCOUNT_SIGN_IN_REQUIRED": return L10n.text("请先登录 DeepSeek，并确认请求地址支持账号认证。")
        case "QUOTA", "ACCOUNT_QUOTA": return L10n.text("当前请求的额度已用尽")
        default: return notice.message
        }
    }

    private var failureCode: String? {
        guard let code = notice.code, !code.isEmpty, code != "INTERRUPTED" else { return nil }
        func normalized(_ text: String) -> String {
            text.replacingOccurrences(of: "_", with: " ")
                .split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased()
        }
        return normalized(code) == normalized(failure) ? nil : code
    }

    var body: some View {
        Group {
            if notice.kind == "retry" {
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.text("重试延迟：{0} ms", "\(Int(notice.delayMs ?? 0))"))
                        Text(L10n.text("失败原因：{0}", "\(failure)")).textSelection(.enabled)
                        if let code = failureCode { Text(code).font(.system(.caption, design: .monospaced)) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    if notice.state == "scheduled" {
                        TimelineView(.periodic(from: .now, by: 1)) { timeline in
                            Text(retryTitle(at: timeline.date))
                        }
                    } else {
                        Text(retryTitle(at: .now))
                    }
                }
            } else if notice.kind == "max-tokens" {
                VStack(alignment: .leading, spacing: 4) {
                    Text(L10n.text("已达到输出 token 上限")).foregroundStyle(.orange)
                    Text(L10n.text("回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。"))
                }
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    Text(["INTERRUPTED", "ACCOUNT_SIGNED_OUT"].contains(notice.code ?? "") ? L10n.text("任务已停止") : L10n.text("本轮运行失败"))
                        .foregroundStyle(DuduStyle.chatError)
                    Text(failure).textSelection(.enabled)
                    if let code = failureCode {
                        Text(code).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    }
                }
            }
        }
        .font(.system(size: 13))
        .foregroundStyle(DuduStyle.chatSecondary)
        .accessibilityIdentifier("chat.notice.\(notice.id)")
    }

    private func retryTitle(at date: Date) -> String {
        let title: String
        switch notice.state {
        case "cancelled": title = L10n.text("模型请求重试已取消")
        case "started": title = L10n.text("已重试模型请求")
        default: title = L10n.text("正在重试模型请求")
        }
        let attempt = L10n.text("{0}（{1}/{2}）", "\(title)", "\(notice.retry ?? 1)", "\(notice.maximum.map(String.init) ?? "∞")")
        guard notice.state == "scheduled" else { return attempt }
        let delay = notice.delayMs ?? 0
        let remaining = (notice.time ?? date.timeIntervalSince1970 * 1000) + delay - date.timeIntervalSince1970 * 1000
        return "\(attempt) · \(max(0, Int(ceil(remaining / 1000))))s"
    }
}

struct ConversationToolSheet: View {
    let call: TranscriptCall
    @Environment(\.conversationAccess) private var access
    @Environment(\.dismiss) private var dismiss
    @State private var detail: ConversationToolDetail?
    @State private var input = ""
    @State private var output = ""
    @State private var failure: String?
    @State private var loading = false
    @State private var retryRevision = 0
    @State private var requestedField: String?
    @State private var requestedOffset = 0
    @State private var loadID = UUID()
    @Environment(\.scenePhase) private var scenePhase

    private var parameters: [String: JSONValue] {
        var values: [String: JSONValue] = ["callId": .string(call.id)]
        if let seq = call.seq { values["seq"] = .number(seq) }
        if let resultSeq = call.resultSeq { values["resultSeq"] = .number(resultSeq) }
        return values
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if let detail {
                        textSection(L10n.text("输入"), text: input, page: detail.input, field: "input")
                        textSection(L10n.text("输出"), text: output, page: detail.output, field: "output")
                        ForEach(detail.images, id: \.id) { image in
                            if let access {
                                ConversationImageThumbnail(
                                    attachment: image, target: access.target, canLoadAttachment: access.connected,
                                    identifier: "tool.image.\(image.id ?? "")", loadImage: access.loadImage
                                )
                            }
                        }
                    }
                    if failure != nil { ConversationFailureView { retryRevision += 1 } }
                }
                .padding(20)
            }
            .overlay {
                if loading && detail == nil { DuduLoadingRing() }
            }
            .navigationTitle(call.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L10n.text("完成")) { dismiss() } } }
        }
        .task(id: "\(access?.connected == true)/\(retryRevision)/\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            await load(field: requestedField, offset: requestedOffset)
        }
    }

    private func textSection(_ title: String, text: String, page: ConversationTextPage, field: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline)
            if text.utf16.count > 2000 {
                ConversationToolText(text: text, identifier: "tool.text.\(field)")
                    .frame(height: 280)
            } else {
                Text(text.isEmpty ? "—" : text)
                    .font(.system(size: 13, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let offset = page.nextOffset {
                Button {
                    requestedField = field
                    requestedOffset = offset
                    retryRevision += 1
                } label: {
                    Group {
                        if requestedField == field && failure == nil {
                            DuduLoadingRing(size: 16, color: DuduStyle.chatTertiary)
                        } else {
                            Text(L10n.text("加载更多"))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(DuduStyle.chatTertiary)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(DuduRowButtonStyle())
                .disabled(loading || (requestedField != nil && failure == nil))
                .accessibilityIdentifier("tool.more.\(field)")
            }
        }
    }

    @MainActor private func load(field: String? = nil, offset: Int = 0) async {
        guard let access else { return }
        let id = UUID()
        loadID = id
        loading = true
        failure = nil
        defer { if loadID == id { loading = false } }
        do {
            var params = parameters
            if let field { params["\(field)Offset"] = .number(Double(offset)) }
            let result: ConversationToolDetail = try await access.read("session.tool", params)
            try Task.checkCancellation()
            guard loadID == id else { return }
            if field == nil {
                detail = result
                input = result.input.text
                output = result.output.text
            } else if field == "input" {
                input += result.input.text
                detail?.input = result.input
            } else if field == "output" {
                output += result.output.text
                detail?.output = result.output
            }
            requestedField = nil
            requestedOffset = 0
        } catch is CancellationError {
        } catch {
            if loadID == id, !Task.isCancelled { failure = error.localizedDescription }
        }
    }
}

private final class ConversationToolTextView: UITextView {
    override var accessibilityValue: String? {
        get { text }
        set {}
    }

    override var accessibilityAttributedValue: NSAttributedString? {
        get { nil }
        set {}
    }
}

private struct ConversationToolText: UIViewRepresentable {
    let text: String
    let identifier: String

    func makeUIView(context: Context) -> UITextView {
        let view = ConversationToolTextView()
        view.isEditable = false
        view.isSelectable = true
        view.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(DuduStyle.chatInk)
        view.tintColor = UIColor(DuduStyle.blue)
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.layoutManager.allowsNonContiguousLayout = true
        view.accessibilityIdentifier = identifier
        view.text = text
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        guard view.text != text else { return }
        let previous = view.text ?? ""
        let offset = view.contentOffset
        view.text = text
        let boundary = previous.utf16.count
        if text.utf16.count > boundary && text.utf16.starts(with: previous.utf16) {
            // The outer sheet stays put. Reveal the start of the new page in the text pane.
            view.layoutIfNeeded()
            view.scrollRangeToVisible((text as NSString).rangeOfComposedCharacterSequence(at: boundary))
        } else {
            view.setContentOffset(offset, animated: false)
        }
    }
}

struct ConversationDiffContent: View {
    let seq: Double
    let index: Int
    let name: String
    @Environment(\.conversationAccess) private var access
    @Environment(\.dismiss) private var dismiss
    @State private var diff: ConversationDiff?
    @State private var layout: ConversationDiffLayout?
    @State private var failure: String?
    @State private var loading = false
    @State private var retryRevision = 0
    @State private var loadID = UUID()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        GeometryReader { viewport in
            ScrollView(.vertical) {
                diffContent
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(minHeight: max(0, viewport.size.height - 32), alignment: .topLeading)
                    .padding(16)
            }
            .modifier(LegacyScrollAnchor(anchor: .topLeading, roles: .initialAndAlignment))
            .accessibilityIdentifier("changes.diff")
            .overlay {
                if loading && diff == nil { DuduLoadingRing() }
            }
        }
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SheetCloseButton { dismiss() }
                .accessibilityIdentifier("changes.diff.close")
            }
        }
        .task(id: "\(access?.connected == true)/\(retryRevision)/\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            await load()
        }
    }

    private var diffContent: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            if let diff {
                if diff.kind == "binary" { Text(L10n.text("二进制文件，无法显示改动")).padding() }
                else if diff.kind == "oversized" { Text(L10n.text("文件过大，无法显示改动")).padding() }
                else {
                    if diff.coarse == true { Text(L10n.text("逐行对比超时，按整个文件替换显示")).padding() }
                    if diff.before == false { Text(L10n.text("本轮新建的文件")).padding() }
                    if diff.after == false { Text(L10n.text("本轮删除的文件")).padding() }
                    if let layout {
                        ForEach(layout.rows) { row in
                            diffRow(row, layout: layout)
                        }
                    }
                    if diff.hunks?.isEmpty == true { Text(L10n.text("两侧内容相同")).padding() }
                }
            }
            if failure != nil { ConversationFailureView { retryRevision += 1 }.padding() }
        }
        .font(.system(size: 12, design: .monospaced))
        .textSelection(.enabled)
    }

    @ViewBuilder
    private func diffRow(_ row: ConversationDiffLayout.Row, layout: ConversationDiffLayout) -> some View {
        if let line = row.line {
            HStack(alignment: .top, spacing: 8) {
                Text(line.old.map(String.init) ?? "").frame(width: layout.lineNumberWidth, alignment: .trailing)
                Text(line.new.map(String.init) ?? "").frame(width: layout.lineNumberWidth, alignment: .trailing)
                Text(verbatim: row.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("changes.diff.\(row.id)")
            }
            .foregroundStyle(row.text.hasPrefix("-") ? DuduStyle.chatError : DuduStyle.chatInk)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 2)
            .background(row.text.hasPrefix("+") ? Color.green.opacity(0.10)
                        : row.text.hasPrefix("-") ? Color.red.opacity(0.08) : Color.clear)
        } else {
            Text(verbatim: row.text)
                .foregroundStyle(DuduStyle.chatSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 10)
                .accessibilityIdentifier("changes.diff.\(row.id)")
        }
    }

    @MainActor private func load() async {
        guard let access else { return }
        let id = UUID()
        loadID = id
        loading = true
        failure = nil
        defer { if loadID == id { loading = false } }
        do {
            let result: ConversationDiff = try await access.read("session.diff", ["seq": .number(seq), "index": .number(Double(index))],
                shouldRetry: shouldRetryConversationChangeRead)
            let prepared = await Task.detached(priority: .userInitiated) { ConversationDiffLayout(result) }.value
            try Task.checkCancellation()
            guard loadID == id else { return }
            diff = result
            layout = prepared
        } catch is CancellationError {
        } catch {
            if loadID == id, !Task.isCancelled { failure = error.localizedDescription }
        }
    }
}
