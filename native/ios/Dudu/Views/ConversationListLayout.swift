import ObjectiveC
import UIKit

/// The conversation List's own layout, with one notice of SwiftUI's kept from it: the cause of the history being thrown to its top (2026-12-26, 78 times in a day on the owner's phone).
///
/// When rows were put in or taken out, SwiftUI collects the rows that changed their height meanwhile and hands them to the layout in one more batch update
/// (`UpdateCoalescingCollectionView.performBatchUpdates` calling `invalidateLayout(with:)` with their index paths). UIKit answers such a notice by forgetting the measured height of EVERY
/// row: the content falls to 52 pt a row (6224 to 312 in the simulator, 6030 to 433 on the phone), does not fill the screen any more, and the offset is clamped to the top until all rows
/// have been measured again. UIKit's own way to measure a row again forgets nothing, so the notice is not passed on and the rows on screen are asked to say their height the UIKit way.
/// A row that is not on screen says its height when it comes in, as every row does.
///
/// Only the conversation's List is changed. If a later iOS does this differently, nothing is held back and `ChatReadingPosition` puts the list back as before (`offsetJumped`).
@MainActor
final class ConversationListLayout: UICollectionViewCompositionalLayout {
    /// The list whose batch update is running its update block now, and whether SwiftUI had a notice for its layout in there.
    private weak static var updating: UICollectionView?
    private static var hasRowsToMeasure = false

    /// Changes the layout that SwiftUI made for this List into this class: it has no stored properties, so the object stays what it is.
    static func adopt(_ scroll: UIScrollView) {
        guard let list = scroll as? UICollectionView, object_getClass(list.collectionViewLayout) === UICollectionViewCompositionalLayout.self else { return }
        self.watchBatchUpdates
        object_setClass(list.collectionViewLayout, ConversationListLayout.self)
    }

    override func invalidateLayout(with context: UICollectionViewLayoutInvalidationContext) {
        if let list = Self.updating, list === self.collectionView, context.invalidatedItemIndexPaths?.isEmpty == false,
           !context.invalidateEverything, !context.invalidateDataSourceCounts {
            Self.hasRowsToMeasure = true
            return
        }
        super.invalidateLayout(with: context)
    }

    private typealias Updates = @convention(block) () -> Void
    private typealias Completion = @convention(block) (Bool) -> Void

    /// SwiftUI's list calls UICollectionView's own `performBatchUpdates` for that last update, which no subclass sees. Every other collection view goes straight through.
    private static let watchBatchUpdates: Void = {
        let selector = #selector(UICollectionView.performBatchUpdates(_:completion:))
        guard let method = class_getInstanceMethod(UICollectionView.self, selector) else { return }
        typealias Perform = @convention(c) (UICollectionView, Selector, Updates?, Completion?) -> Void
        let perform = unsafeBitCast(method_getImplementation(method), to: Perform.self)
        let watched: @convention(block) (UICollectionView, Updates?, Completion?) -> Void = { list, updates, completion in
            MainActor.assumeIsolated {
                guard let updates, list.collectionViewLayout is ConversationListLayout else { return perform(list, selector, updates, completion) }
                ConversationListLayout.update(list, updates) { perform(list, selector, $0, completion) }
            }
        }
        method_setImplementation(method, imp_implementationWithBlock(watched))
    }()

    private static func update(_ list: UICollectionView, _ updates: @escaping Updates, perform: (@escaping Updates) -> Void) {
        let outer = self.hasRowsToMeasure
        self.hasRowsToMeasure = false
        perform {
            MainActor.assumeIsolated {
                let previous = self.updating
                self.updating = list
                updates()
                self.updating = previous
            }
        }
        if self.hasRowsToMeasure { list.visibleCells.forEach { $0.invalidateIntrinsicContentSize() } }
        self.hasRowsToMeasure = outer
    }
}
