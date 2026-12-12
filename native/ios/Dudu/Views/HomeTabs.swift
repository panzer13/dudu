import SwiftUI

/// The system owns the tab items, badges, glass selection and press/drag interaction.
/// The inbox and settings glyphs share their two states with Android (`scripts/render-tab-icons.mjs`).
struct HomeTabs<Board: View, Inbox: View, Tasks: View, Settings: View>: View {
    @Binding var selection: HomeTab
    let boardUnread: Int
    let inboxUnread: Int
    let hidesBar: Bool
    @ViewBuilder var board: () -> Board
    @ViewBuilder var inbox: () -> Inbox
    @ViewBuilder var tasks: () -> Tasks
    @ViewBuilder var settings: () -> Settings

    @ViewBuilder
    var body: some View {
        if #available(iOS 18.0, *), !DuduCompat.usesLegacyPaths {
            modernTabs
        } else {
            legacyTabs
        }
    }

    /// iOS 17: the same four items through `tabItem`, which iOS 18's `Tab` replaces.
    private var legacyTabs: some View {
        TabView(selection: $selection) {
            page(board())
                .tabItem { tabLabel(.board, outline: .issueStatus, filled: Image("Home-BoardSelected"), renderingMode: .original) }
                .tag(HomeTab.board)
                .badge(boardUnread)
            page(inbox())
                .tabItem { tabLabel(.inbox, outline: "Home-InboxOutline", filled: "Home-InboxSelected") }
                .tag(HomeTab.inbox)
                .badge(inboxUnread)
            page(tasks())
                .tabItem { tabLabel(.tasks, outline: .schedule, filled: Image("Home-TasksSelected"), renderingMode: .original) }
                .tag(HomeTab.tasks)
            page(settings())
                .tabItem { tabLabel(.settings, outline: "Home-SettingsOutline", filled: "Home-SettingsSelected") }
                .tag(HomeTab.settings)
        }
        .tint(DuduStyle.ink)
    }

    @available(iOS 18.0, *)
    private var modernTabs: some View {
        TabView(selection: $selection) {
            Tab(value: HomeTab.board) {
                page(board())
            } label: {
                tabLabel(.board, outline: .issueStatus,
                         filled: Image("Home-BoardSelected"), renderingMode: .original)
            }
            .badge(boardUnread)

            Tab(value: HomeTab.inbox) {
                page(inbox())
            } label: {
                tabLabel(.inbox, outline: "Home-InboxOutline", filled: "Home-InboxSelected")
            }
            .badge(inboxUnread)

            Tab(value: HomeTab.tasks) {
                page(tasks())
            } label: {
                tabLabel(.tasks, outline: .schedule, filled: Image("Home-TasksSelected"), renderingMode: .original)
            }

            Tab(value: HomeTab.settings) {
                page(settings())
            } label: {
                tabLabel(.settings, outline: "Home-SettingsOutline", filled: "Home-SettingsSelected")
            }
        }
        .tabViewStyle(.tabBarOnly)
        .tint(DuduStyle.ink)
    }

    private func tabLabel(_ tab: HomeTab, outline: DuduGlyph, filled: Image,
                          renderingMode: Image.TemplateRenderingMode = .template) -> DuduLabel {
        if selection == tab {
            return DuduLabel(tab.title, image: filled, renderingMode: renderingMode)
        }
        return DuduLabel(tab.title, icon: outline)
    }

    private func tabLabel(_ tab: HomeTab, outline: String, filled: String) -> DuduLabel {
        let selected = selection == tab
        return DuduLabel(tab.title, image: Image(selected ? filled : outline),
                         renderingMode: selected ? .original : .template)
    }

    @ViewBuilder
    private func page<Content: View>(_ content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .tint(DuduStyle.ink)
                .toolbar(hidesBar ? .hidden : .automatic, for: .tabBar)
                .scrollEdgeEffectHidden(true, for: .bottom)
        } else {
            content
                .tint(DuduStyle.ink)
                .toolbar(hidesBar ? .hidden : .automatic, for: .tabBar)
        }
    }
}

extension View {
    /// A page pushed over a tab root takes the tab bar with it, in step with the push and the pop, because the page itself says so: the root used to hide the bar once it had
    /// disappeared, so the bar went late and came back with a jump (owner, 2026-11-21: "延迟消失…猛然出现…非常的吓人"). `.automatic` on the roots leaves this to the pushed page.
    func hidesTabBarWhenPushed() -> some View {
        toolbar(.hidden, for: .tabBar)
    }
}
