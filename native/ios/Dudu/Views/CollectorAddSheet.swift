import SwiftUI

/// The inbox's "+": 添加收集器 as a popup over the inbox. The form, its values and its saving are the settings' own page for it (the collectors section, target `add`), drawn by
/// `NativeSettingsView`; only the header is this sheet's (取消 and 保存, as the task editor's).
struct CollectorAddSheet: View {
    @ObservedObject var store: DuduStore
    let report: SettingsReport

    @Environment(\.dismiss) private var dismiss
    @StateObject private var navigator = SettingsNavigator()
    @StateObject private var model = SettingsPageModel(location: SettingsLocation(section: "collectors", target: "add"))
    @State private var confirmingDiscard = false

    private var canSave: Bool {
        model.canSave && !model.busy && store.status == .connected
    }

    var body: some View {
        NavigationStack {
            NativeSettingsView(navigator: navigator, store: store, topInset: 0, displayedModel: model, report: report)
                .navigationTitle(L10n.text("添加收集器"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.text("取消")) {
                            if model.isChanged { confirmingDiscard = true } else { dismiss() }
                        }
                        .disabled(model.busy)
                        .accessibilityIdentifier("collector.add.cancel")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button {
                            save()
                        } label: {
                            if model.busy { DuduLoadingRing() } else { Text(L10n.text("保存")) }
                        }
                        .disabled(!canSave)
                        .accessibilityIdentifier("collector.add.save")
                    }
                }
        }
        .presentationDetents([.height(560), .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(32)
        .interactiveDismissDisabled(model.busy || model.isChanged)
        .confirmationDialog(L10n.text("有未保存的修改"), isPresented: $confirmingDiscard, titleVisibility: .visible) {
            Button(L10n.text("放弃"), role: .destructive) { dismiss() }
            Button(L10n.text("保存修改")) { save() }
                .disabled(!canSave)
        }
    }

    private func save() {
        guard let act = model.page?.save?.act else { return }
        Task {
            if await model.act(act, form: true, using: store, report: report) { dismiss() }
        }
    }
}
