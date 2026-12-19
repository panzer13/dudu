import SwiftUI

/// Keep action presentations on the page so a row can move or refresh while its sheet is open.
struct BoardConversationActions {
    var editing: IssueActionRequest?
    var removing: BoardIssue?
    var renaming: BoardIssue?
    var renameTitle = ""

    mutating func rename(_ issue: BoardIssue) {
        renameTitle = issue.title
        renaming = issue
    }
}

/// The homepage and search use the same menu, action sheets and confirmations.
struct BoardConversationMenu: View {
    let entry: BoardConversation
    @ObservedObject var board: BoardModel
    @ObservedObject var store: DuduStore
    @Binding var actions: BoardConversationActions
    let onDetail: (BoardIssue) -> Void
    let onAction: () -> Void
    var onChanged: () -> Void = {}

    private var current: BoardConversation {
        board.conversationsByTab[.all]?.first { $0.id == entry.id } ?? entry
    }
    private var available: Bool {
        store.status == .connected && !board.changing.contains(current.id)
            && current.issue.map { !board.deleting.contains($0.id) } != false
    }

    var body: some View {
        Button { onAction(); Task { await board.setPinned(current, using: store); onChanged() } } label: {
            DuduLabel(current.pinned ? L10n.text("取消置顶") : L10n.text("置顶"), icon: current.pinActionGlyph)
        }.disabled(!available)
        Button { onAction(); Task { await board.toggleUnread(current, using: store); onChanged() } } label: {
            Label(current.unread ? L10n.text("清除未读") : L10n.text("标为未读"), image: current.readActionImage)
        }.disabled(!available || current.sessionId == nil)
        if let issue = current.issue {
            Divider()
            quickAction(.status, for: issue)
            Button { onAction(); actions.rename(issue) } label: {
                DuduLabel(L10n.text("重命名"), icon: .rename)
            }.disabled(!available)
            Divider()
            ForEach(IssueQuickAction.shown(for: issue)) { action in
                if action == .status {
                    Button { onAction(); onDetail(issue) } label: {
                        DuduLabel(L10n.text("详情"), icon: .issueDetails)
                    }
                } else {
                    quickAction(action, for: issue)
                }
            }
            Divider()
            Button { onAction(); Task { await board.complete(issue, using: store); onChanged() } } label: {
                DuduLabel(L10n.text("完成"), icon: .check)
            }.disabled(!available || issue.statusType == "done")
            Button(role: .destructive) { onAction(); actions.removing = issue } label: {
                DuduLabel(L10n.text("删除"), icon: .trash)
            }.disabled(!available)
        }
    }

    private func quickAction(_ action: IssueQuickAction, for issue: BoardIssue) -> some View {
        Button { onAction(); actions.editing = IssueActionRequest(issue: issue, action: action) } label: {
            DuduLabel(action.title, icon: action.glyph)
        }.disabled(!action.isAvailable(for: issue) || !available)
    }
}

private struct BoardConversationActionPresentation: ViewModifier {
    @Binding var actions: BoardConversationActions
    @ObservedObject var board: BoardModel
    @ObservedObject var store: DuduStore
    let isActive: Bool
    let onChanged: () -> Void

    func body(content: Content) -> some View {
        content
            .sheet(item: $actions.editing, onDismiss: onChanged) { request in
                if request.action == .subIssue {
                    NewIssueSheet(board: board, store: store, parent: request.issue)
                } else {
                    IssueActionsSheet(board: board, store: store, issue: request.issue, action: request.action)
                }
            }
            .alert(
                actions.removing.map { L10n.text("删除“{0} {1}”？", $0.reference, $0.title) } ?? L10n.text("删除"),
                isPresented: Binding(get: { actions.removing != nil }, set: { if !$0 { actions.removing = nil } })
            ) {
                Button(L10n.text("取消"), role: .cancel) { actions.removing = nil }
                Button(L10n.text("删除"), role: .destructive) {
                    guard let issue = actions.removing else { return }
                    actions.removing = nil
                    Task { await board.delete(issue, using: store); onChanged() }
                }
            } message: {
                Text(L10n.text("将删除这条事项、活动和本地关联。来源消息和会话历史会保留。"))
            }
            .alert(L10n.text("重命名"), isPresented: Binding(
                get: { actions.renaming != nil }, set: { if !$0 { actions.renaming = nil } }
            )) {
                TextField("", text: $actions.renameTitle)
                Button(L10n.text("取消"), role: .cancel) { actions.renaming = nil }
                Button(L10n.text("保存")) { rename() }
                    .disabled(actions.renameTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || actions.renameTitle.count > 300)
            }
            .onChange(of: store.activeComputer?.id) { _, _ in actions = BoardConversationActions() }
            .onChange(of: isActive) { _, active in if !active { actions = BoardConversationActions() } }
    }

    private func rename() {
        guard let issue = actions.renaming else { return }
        let title = actions.renameTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        actions.renaming = nil
        let computer = store.activeComputer?.id
        Task {
            if await board.update(issue, patch: ["title": .string(title)], using: store) == nil, computer == store.activeComputer?.id {
                board.report?(DuduToastMessage(text: L10n.text("更改没能保存"), kind: .error))
            }
            if computer == store.activeComputer?.id { onChanged() }
        }
    }
}

extension View {
    func boardConversationActions(
        _ actions: Binding<BoardConversationActions>, board: BoardModel, store: DuduStore, isActive: Bool,
        onChanged: @escaping () -> Void = {}
    ) -> some View {
        modifier(BoardConversationActionPresentation(actions: actions, board: board, store: store, isActive: isActive, onChanged: onChanged))
    }
}
