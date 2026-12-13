import Foundation

/// Retries passive reads until they succeed or their original screen is left.
@MainActor
enum ReadRecovery {
    static func read<Value>(
        while isCurrent: () -> Bool,
        wait: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onRetry: () -> Void = {},
        shouldRetry: (Error) -> Bool = { _ in true },
        operation: () async throws -> Value
    ) async throws -> Value {
        var attempt = 0
        while true {
            try Task.checkCancellation()
            guard isCurrent() else { throw CancellationError() }
            do {
                let value = try await operation()
                try Task.checkCancellation()
                guard isCurrent() else { throw CancellationError() }
                return value
            } catch {
                try Task.checkCancellation()
                guard isCurrent() else { throw CancellationError() }
                if error is CancellationError { throw error }
                guard shouldRetry(error) else { throw error }
                onRetry()
                DuduLog.networkFailure("read.retry", error: error)
                let seconds = min(30, 1 << min(attempt, 5))
                attempt += 1
                try await wait(.seconds(seconds))
            }
        }
    }
}
