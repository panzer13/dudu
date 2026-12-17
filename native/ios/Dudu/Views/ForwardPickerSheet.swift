import SwiftUI

/// 转发: where a collected record, or the chosen records, can go (owner, 2026-11-18, the inbox redesign; the drawings are `.local/designs/inbox-forward-2026-11-18/`): the conversations of the open issues that
/// have a session, the one touched last first, in one white card (a 48pt tile in the colour of the title, "REF title", the Agent's logo); a box finds one by its number or its words. One conversation only
/// (owner: "我们的转发不需要多选"). A tap asks once more, in a card over the list (转发给, the conversation, what goes); 转发 sends it and the sheet goes, 取消 puts the card away.
struct ForwardPickerSheet: View {
    let records: [CollectorRecord]
    @ObservedObject var board: BoardModel
    @ObservedObject var store: DuduStore
    /// Sends the note and records together to the conversation of the issue.
    let onForward: (BoardIssue, String) async -> Bool

    private enum Field: Hashable { case search, note }
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Field?
    @State private var issues: [BoardIssue]?
    @State private var supportsNote = false
    @State private var failed = false
    @State private var query = ""
    @State private var chosen: BoardIssue?
    @State private var note = ""
    @State private var confirmationBodyHeight: CGFloat?
    @State private var sending = false
    @State private var sendFailed = false

    private var shown: [BoardIssue] {
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let issues else { return [] }
        return words.isEmpty ? issues : issues.filter {
            $0.title.localizedCaseInsensitiveContains(words) || $0.reference.localizedCaseInsensitiveContains(words)
                || $0.parent?.matches(words, child: $0.title) == true
        }
    }

    var body: some View {
        QuickSheetPage(title: L10n.text("转发"), onClose: { dismiss() }, centersTitle: true, loading: issues == nil && !failed, actions: {}, filters: {
            searchField.padding(.bottom, 6)
        }) {
            list
        } footer: {}
        .allowsHitTesting(chosen == nil)
        .accessibilityHidden(chosen != nil)
        .overlay {
            if let chosen {
                confirmation(chosen)
                    .transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.18), value: chosen?.id)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
        .presentationBackground(DuduStyle.sheet)
        .interactiveDismissDisabled(chosen != nil)
        .onChange(of: store.activeComputer?.id) { _, _ in dismiss() }
        .task {
            if let destinations = await board.forwardDestinations(using: store) {
                issues = destinations.issues
                supportsNote = destinations.supportsNote
            } else {
                failed = true
            }
        }
    }

    // MARK: The list

    /// The glass field of the sidebar's search, in 40pt (owner's drawing): the words are typed here.
    private var searchField: some View {
        HStack(spacing: 10) {
            DuduIcon(.search, size: 18).foregroundStyle(DuduStyle.muted)
            TextField(L10n.text("搜索"), text: $query)
                .font(.system(size: 16))
                .textFieldStyle(.plain)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .focused($focused, equals: .search)
                .accessibilityIdentifier("picker.query")
            if !query.isEmpty {
                Button { query = "" } label: {
                    DuduIcon(.close, size: 14)
                        .foregroundStyle(DuduStyle.muted)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.text("清除搜索"))
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, query.isEmpty ? 14 : 4)
        .frame(height: 40)
        .duduGlass(in: Capsule())
        .padding(.horizontal, DuduLayout.sidebarPadding)
    }

    @ViewBuilder
    private var list: some View {
        if let issues {
            if shown.isEmpty {
                Text(issues.isEmpty ? L10n.text("没有事项") : L10n.text("没有找到事项"))
                    .font(.system(size: 15))
                    .foregroundStyle(DuduStyle.muted)
                    .frame(maxWidth: .infinity, minHeight: 160)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.text("最近会话"))
                        .font(.system(size: 13))
                        .foregroundStyle(DuduStyle.muted)
                        .padding(.leading, 2)
                        .padding(.top, 16)
                    VStack(spacing: 0) {
                        ForEach(shown) { issue in
                            row(issue)
                            if issue.id != shown.last?.id { QuickTodoSeparator(leading: 74) }
                        }
                    }
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                }
            }
        } else if failed {
            Text(L10n.text("事项没能加载"))
                .font(.system(size: 15))
                .foregroundStyle(DuduStyle.muted)
                .frame(maxWidth: .infinity, minHeight: 160)
        } else {
            Color.clear.frame(height: 160)
        }
    }

    /// A conversation as the home list draws it: its tile, "REF title" in one line, the Agent's logo at the right.
    private func row(_ issue: BoardIssue) -> some View {
        Button {
            focused = nil
            note = ""
            sendFailed = false
            chosen = issue
        } label: {
            HStack(spacing: 12) {
                ConversationTile(title: issue.title, size: 48)
                destination(issue, terms: SearchText.terms(query))
                    .font(.system(size: 16))
                    .foregroundStyle(DuduStyle.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let agent = issue.sessionAgent { AgentLogo(agent: agent, size: 16) }
            }
            .padding(.horizontal, 14)
            .frame(height: 66)
            .contentShape(Rectangle())
        }
        .buttonStyle(DuduRowButtonStyle())
        .accessibilityIdentifier("picker.issue.\(issue.id)")
    }

    private func destination(_ issue: BoardIssue, terms: [String] = []) -> some View {
        HStack(spacing: 4) {
            SearchText.marked(issue.reference, terms: terms).fixedSize()
            BoardConversationTitle(title: issue.title, parent: issue.parent, terms: terms)
        }
    }

    // MARK: The card that asks once more

    private func confirmation(_ issue: BoardIssue) -> some View {
        GeometryReader { geometry in
            // Only the backdrop ignores the keyboard. The buttons stay outside the scrollable body.
            let compact = geometry.size.height < 300
            let inset: CGFloat = compact ? 12 : 24
            let gap: CGFloat = compact || sendFailed ? 14 : 30
            let margin: CGFloat = compact ? 6 : 16
            let bodyLimit = max(0, geometry.size.height - 2 * (inset + margin) - gap - 46)
            ZStack {
                Color.black.opacity(0.32)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: cancel)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: gap) {
                    ScrollView {
                        confirmationBody(issue)
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { confirmationBodyHeight = $0 }
                    }
                    .modifier(LegacyScrollAnchor(anchor: .bottom, roles: .sizeChanges))
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(height: min(confirmationBodyHeight ?? (supportsNote ? 232 : 172), bodyLimit))
                    confirmationButtons(issue)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, inset)
                .frame(width: min(321, max(0, geometry.size.width - 32)))
                .background(Color.white, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .shadow(color: .black.opacity(0.13), radius: 14, y: 3)
                .accessibilityAddTraits(.isModal)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func confirmationBody(_ issue: BoardIssue) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(L10n.text("转发给"))
                .font(.system(size: 13))
                .foregroundStyle(DuduStyle.muted)
            HStack(spacing: 12) {
                ConversationTile(title: issue.title, size: 40)
                destination(issue)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(DuduStyle.ink)
                    .lineLimit(1)
            }
            .padding(.top, 6)
            preview.padding(.top, 18)
            if supportsNote { noteField.padding(.top, 12) }
            if sendFailed {
                Text(L10n.text("更改没能保存"))
                    .font(.system(size: 13))
                    .foregroundStyle(DuduStyle.chatError)
                    .padding(.top, 12)
                    .accessibilityIdentifier("picker.failed")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var noteField: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let label = L10n.text("留言")
        return TextField(label, text: $note, prompt: Text(label).foregroundStyle(DuduStyle.chatTertiary), axis: .vertical)
            .font(.system(size: 16))
            .foregroundStyle(DuduStyle.ink)
            .tint(DuduStyle.blue)
            .textFieldStyle(.plain)
            .lineLimit(1...4)
            .focused($focused, equals: .note)
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .frame(minHeight: 48)
            .background(.white, in: shape)
            .overlay { shape.strokeBorder(focused == .note ? DuduStyle.blue : DuduStyle.ink.opacity(0.16)).allowsHitTesting(false) }
            .disabled(sending)
            .accessibilityIdentifier("picker.note")
    }

    private func confirmationButtons(_ issue: BoardIssue) -> some View {
        HStack(spacing: 12) {
            Button(action: cancel) {
                Text(L10n.text("取消"))
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(DuduStyle.ink)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .contentShape(Capsule())
            }
            .buttonStyle(DuduGlassCapsuleButtonStyle())
            .disabled(sending)
            .accessibilityIdentifier("picker.cancel")
            Button { send(to: issue) } label: {
                Group {
                    if sending {
                        DuduLoadingRing(color: .white)
                    } else {
                        Text(L10n.text("转发")).font(.system(size: 16, weight: .medium))
                    }
                }
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity)
                .frame(height: 46)
                .background(DuduStyle.ink, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(DuduQuietPressStyle())
            .disabled(sending)
            .accessibilityLabel(L10n.text("转发"))
            .accessibilityIdentifier("picker.forward")
        }
    }

    /// What goes, as the list shows it: the title of the record and its number, who and where; for several, the first one's title and how many are chosen.
    private var preview: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(records.first?.title ?? "")
                .font(.system(size: 15, weight: .medium))
                .lineSpacing(2)
                .foregroundStyle(DuduStyle.ink)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            Text(previewLine)
                .font(.system(size: 12))
                .foregroundStyle(DuduStyle.muted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(DuduStyle.selected, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var previewLine: String {
        guard records.count == 1, let record = records.first else { return L10n.text("已选 {0} 条", "\(records.count)") }
        return [record.ref ?? "", record.byLine].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func cancel() {
        guard !sending else { return }
        focused = nil
        chosen = nil
    }

    private func send(to issue: BoardIssue) {
        guard !sending else { return }
        let message = note.trimmingCharacters(in: .whitespacesAndNewlines)
        focused = nil
        sending = true
        sendFailed = false
        Task {
            let went = await onForward(issue, message)
            sending = false
            if went { dismiss() } else { sendFailed = true }
        }
    }
}
