import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The system camera for the composer's 相机 tile: one photo or one video per opening.
struct CameraCapture: UIViewControllerRepresentable {
    struct Media: OptionSet {
        let rawValue: Int
        static let photo = Media(rawValue: 1)
        static let video = Media(rawValue: 2)

        init(rawValue: Int) { self.rawValue = rawValue }
        init(photos: Bool, videos: Bool) {
            self = []
            if photos { insert(.photo) }
            if videos { insert(.video) }
        }
    }

    enum Result {
        case photo(Data)
        case video(URL)
        case cancelled
    }

    static var isAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    /// False once the person has refused (or the device forbids) camera access; the first use asks.
    static var isAllowed: Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .denied, .restricted: return false
        default: return true
        }
    }

    let media: Media
    let onCapture: (Result) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCapture: onCapture) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        var types: [String] = []
        if media.contains(.photo) { types.append(UTType.image.identifier) }
        if media.contains(.video) { types.append(UTType.movie.identifier) }
        picker.mediaTypes = types
        picker.videoQuality = .typeHigh
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onCapture: (Result) -> Void
        init(onCapture: @escaping (Result) -> Void) { self.onCapture = onCapture }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let url = info[.mediaURL] as? URL {
                onCapture(.video(url))
            } else if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.95) {
                onCapture(.photo(data))
            } else {
                onCapture(.cancelled)
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCapture(.cancelled)
        }
    }
}
