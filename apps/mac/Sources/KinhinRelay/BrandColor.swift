import AppKit
import SwiftUI

extension Color {
  /// Kinhin Relay's blue for progress and running jobs: `accent` in `packages/brand/src/index.ts`, for
  /// the light and the dark appearance.
  static let brand = Color(
    nsColor: NSColor(name: nil) { appearance in
      appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        ? NSColor(srgbRed: 0x3D / 255, green: 0x8B / 255, blue: 0xFF / 255, alpha: 1)
        : NSColor(srgbRed: 0x1D / 255, green: 0x5F / 255, blue: 0xE0 / 255, alpha: 1)
    })
}
