import Testing
import UIKit
@testable import Dudu

@MainActor struct ComposerPhotosTests {
    private func imageData() -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 320, height: 160)).pngData { context in
            UIColor.blue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 320, height: 160))
        }
    }

    @Test func `a thumbnail is available while the upload can still be cancelled`() async {
        let data = imageData()
        let preparation = Task {
            await PhotoAttachments.prepare(data, id: UUID().uuidString) { preview in
                #expect(preview.image.cgImage?.width == 260)
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        let result = await preparation.value
        #expect(preparation.isCancelled)
        #expect(result == nil)
    }

    @Test func `a slow first read never blocks later previews or allows partial sends`() async throws {
        let photos = ComposerPhotos()
        let data = imageData()
        let delayed = AsyncStream<Data>.makeStream()
        photos.enqueue { await delayed.stream.first { _ in true } }
        photos.enqueue { data }
        photos.enqueue { data }
        let order = photos.items.map(\.id)
        #expect(photos.items.count == 3)
        #expect(photos.items[2].task == nil)
        await photos.items[1].task?.value
        await photos.items[2].task?.value
        #expect(photos.items[1].prepared?.thumbnailImage != nil)
        #expect(photos.items[2].prepared != nil)
        #expect(photos.attachments == nil)
        delayed.continuation.yield(data)
        await photos.items[0].task?.value
        let sent = try #require(photos.attachments)
        #expect(sent.map(\.id) == order)
        photos.enqueue { data }
        photos.didSend(sent)
        #expect(photos.items.count == 1)
        photos.reset()
    }

    @Test func `cancel and target switch discard late reads without removing new photos`() async throws {
        let photos = ComposerPhotos()
        let data = imageData()
        let waiting = AsyncStream<CheckedContinuation<Data?, Never>>.makeStream()
        for _ in 0...PhotoAttachments.maximumPhotoCount {
            photos.enqueue { await withCheckedContinuation { waiting.continuation.yield($0) } }
        }
        #expect(photos.items.count == PhotoAttachments.maximumPhotoCount)
        var reads = waiting.stream.makeAsyncIterator()
        let first = await reads.next()
        let second = await reads.next()
        let oldTasks = photos.items.compactMap(\.task)
        photos.remove(id: photos.items[0].id)
        #expect(photos.remainingCount == 1)
        #expect(oldTasks.first?.isCancelled == true)
        photos.reset()
        photos.enqueue { data }
        let newID = try #require(photos.items.first?.id)
        first?.resume(returning: data)
        second?.resume(returning: nil)
        for task in oldTasks { await task.value }
        await photos.items.first?.task?.value
        #expect(photos.attachments?.map(\.id) == [newID])
        #expect(photos.notice == nil)
    }

    @Test func `a failed import releases its slot and preserves the other image`() async throws {
        let photos = ComposerPhotos()
        let data = imageData()
        photos.enqueue { Data() }
        photos.enqueue { data }
        let kept = photos.items[1].id
        for task in photos.items.compactMap(\.task) { await task.value }
        #expect(photos.notice != nil)
        #expect(photos.attachments?.map(\.id) == [kept])
    }
}
