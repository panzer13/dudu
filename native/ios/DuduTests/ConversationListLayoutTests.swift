import UIKit
import XCTest
@testable import Dudu

/// 2026-12-26: the history was thrown to its top 78 times in a day. SwiftUI's List tells its layout inside a batch update that a row changed its height, and UIKit then forgets the height of
/// every row (`ConversationListLayout`).
@MainActor
final class ConversationListLayoutTests: XCTestCase {
    func testARowThatChangedItsHeightInABatchUpdateLeavesTheListWhereItIs() {
        XCTAssertLessThan(offsetAfterTheNotice(adopted: false), 0, "UIKit no longer forgets the heights: ConversationListLayout can go")
        XCTAssertEqual(offsetAfterTheNotice(adopted: true), 2_000, accuracy: 1)
    }

    /// Ten rows of 300 pt, estimated at 44, scrolled to 2000; then the notice as SwiftUI gives it. The offset right after the update: a later pass measures the rows again and hides the throw.
    private func offsetAfterTheNotice(adopted: Bool) -> CGFloat {
        let layout = UICollectionViewCompositionalLayout.list(using: .init(appearance: .plain))
        let list = UICollectionView(frame: CGRect(x: 0, y: 0, width: 400, height: 800), collectionViewLayout: layout)
        let rows = Rows()
        list.register(TallCell.self, forCellWithReuseIdentifier: "row")
        list.dataSource = rows
        list.contentInset.top = 100
        let window = UIWindow(frame: list.frame)
        window.addSubview(list)
        window.isHidden = false
        if adopted { ConversationListLayout.adopt(list) }
        for y in stride(from: CGFloat(0), through: 2_000, by: 200) {
            list.contentOffset.y = y
            list.layoutIfNeeded()
        }
        UIView.performWithoutAnimation {
            list.performBatchUpdates {
                let context = UICollectionViewLayoutInvalidationContext()
                context.invalidateItems(at: [IndexPath(item: 9, section: 0)])
                list.collectionViewLayout.invalidateLayout(with: context)
            }
        }
        withExtendedLifetime(rows) {}
        return list.contentOffset.y
    }

    private final class Rows: NSObject, UICollectionViewDataSource {
        func collectionView(_: UICollectionView, numberOfItemsInSection _: Int) -> Int { 10 }
        func collectionView(_ list: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
            list.dequeueReusableCell(withReuseIdentifier: "row", for: path)
        }
    }

    private final class TallCell: UICollectionViewCell {
        override func preferredLayoutAttributesFitting(_ attributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
            attributes.frame.size.height = 300
            return attributes
        }
    }
}
