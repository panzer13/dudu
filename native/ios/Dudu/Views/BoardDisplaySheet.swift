import SwiftUI

struct BoardDisplaySheet: View {
    @ObservedObject var board: BoardModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        QuickSheetPage(
            title: L10n.text("属性"),
            onClose: { dismiss() },
            closeGlyph: .check,
            centersTitle: true,
            leading: QuickSheetLeading(
                title: L10n.text("重置"),
                isEnabled: board.displayProperties != BoardDisplayProperties(),
                action: { board.setDisplayProperties(project: false, priority: false) }
            ),
            horizontalInset: 16,
            actions: {},
            filters: {}
        ) {
            FilterCard {
                property(L10n.text("项目"), value: Binding(
                    get: { board.displayProperties.project },
                    set: { board.setDisplayProperties(project: $0) }
                )) {
                    DuduIcon(.issueProject, size: 18)
                        .foregroundStyle(DuduStyle.muted)
                }
                Divider().padding(.horizontal, 16)
                property(L10n.text("优先级"), value: Binding(
                    get: { board.displayProperties.priority },
                    set: { board.setDisplayProperties(priority: $0) }
                )) {
                    IssuePriorityIcon(priority: .high)
                        .frame(width: 18, height: 18)
                }
            }
        } footer: {}
        .tint(DuduStyle.ink)
        .presentationDetents([.height(188)])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(31)
        .presentationBackground(DuduStyle.sheet)
    }

    private func property<Icon: View>(_ title: String, value: Binding<Bool>, @ViewBuilder icon: () -> Icon) -> some View {
        HStack(spacing: 12) {
            icon()
            Text(title).font(.system(size: 16))
            Spacer(minLength: 12)
            Toggle(title, isOn: value)
                .labelsHidden()
                .frame(width: 51, height: 31)
                .scaleEffect(0.8)
                .frame(width: 41, height: 25)
        }
        .padding(.horizontal, 16)
        .frame(height: 48)
    }
}
