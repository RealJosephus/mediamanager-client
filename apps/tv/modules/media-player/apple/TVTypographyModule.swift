import ExpoModulesCore
import UIKit

public final class TVTypographyModule: Module {
    public func definition() -> ModuleDefinition {
        Name("TVTypography")
        Function("glyphFamilies") { () -> [String: String] in
            let installed = Set(UIFont.familyNames)
            let preferences = [
                "zh-CN": ["PingFang SC", "Heiti SC"],
                "zh-TW": ["PingFang TC", "Heiti TC"],
                "zh-HK": ["PingFang HK", "PingFang TC", "Heiti TC"],
                "ja-JP": ["Hiragino Sans", "Hiragino Kaku Gothic ProN"],
                "ko-KR": ["Apple SD Gothic Neo"]
            ]
            return preferences.compactMapValues { names in names.first(where: installed.contains) }
        }
    }
}
