/// Kinhin Relay's ring from `packages/brand/assets`, on a 36 by 36 grid: `app-icon.svg` in color and
/// `mark.svg` in one color for the menu bar. The type keeps the name of the robot head it replaced.
public enum RobotHead {
  public struct Layer: Sendable {
    public var d: String
    public var fill: UInt32?
    public var stroke: UInt32?
    public var lineWidth = 1.0
    public var roundCaps = false
    /// Fill with the even-odd rule, so an inner shape cuts a hole.
    public var evenOdd = false
  }

  public static let size = 36.0

  /// A rounded square, inset so its edge isn't cut off.
  private static let tile =
    "M8.1 0.5H27.9C32.097 0.5 35.5 3.903 35.5 8.1V27.9C35.5 32.097 32.097 35.5 27.9 35.5H8.1C3.903 35.5 0.5 32.097 0.5 27.9V8.1C0.5 3.903 3.903 0.5 8.1 0.5Z"
  /// The ring as it sits on the tile.
  private static let tileRing =
    "M18 8.8C23.081 8.8 27.2 12.919 27.2 18C27.2 23.081 23.081 27.2 18 27.2C12.919 27.2 8.8 23.081 8.8 18C8.8 12.919 12.919 8.8 18 8.8Z"
  /// The ring on its own.
  private static let ring =
    "M18 4.5C25.456 4.5 31.5 10.544 31.5 18C31.5 25.456 25.456 31.5 18 31.5C10.544 31.5 4.5 25.456 4.5 18C4.5 10.544 10.544 4.5 18 4.5Z"

  /// The blue ring on its dark tile, as the app icon.
  public static let color: [Layer] = [
    Layer(d: tile, fill: 0x05060A, stroke: 0x28292D),
    Layer(d: tileRing, stroke: 0x3D8BFF, lineWidth: 1.9),
  ]

  /// Black on clear, for a template image.
  public static let template: [Layer] = [
    Layer(d: ring, stroke: 0, lineWidth: 2.8)
  ]
}
