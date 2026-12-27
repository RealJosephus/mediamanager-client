Pod::Spec.new do |s|
  s.name = 'TVBookFiles'
  s.version = '0.1.0'
  s.summary = 'Paged native book rendering for Apple TV'
  s.homepage = 'https://github.com/RealJosephus/mediamanager-client'
  s.source = { :git => s.homepage + '.git' }
  s.authors = 'MediaManager contributors'
  s.license = { :type => 'GPL-3.0-or-later' }
  s.platforms = { :tvos => '16.4' }
  s.static_framework = true
  s.swift_version = '5.9'
  s.source_files = '*.swift'
  s.vendored_frameworks = 'vendor/libarchive.xcframework'
  s.libraries = 'z', 'bz2', 'iconv', 'xml2'
  s.frameworks = 'CoreText', 'CoreGraphics', 'ImageIO', 'UIKit'
  s.dependency 'ExpoModulesCore'
  s.dependency 'TVPlayback'
  bridge = File.expand_path('../../../../tauri/mobile/ios/Bridge', __dir__)
  s.pod_target_xcconfig = { 'SWIFT_INCLUDE_PATHS' => %Q[$(inherited) "#{bridge}"] }
end
