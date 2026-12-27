require 'json'

Pod::Spec.new do |s|
  s.name = 'TVPlayback'
  s.version = '0.1.0'
  s.summary = 'MediaManager television playback surface'
  s.homepage = 'https://github.com/RealJosephus/mediamanager-client'
  s.source = { :git => s.homepage + '.git' }
  s.authors = 'MediaManager contributors'
  s.license = { :type => 'GPL-3.0-or-later' }
  s.platforms = { :tvos => '16.4' }
  s.static_framework = true
  s.resources = 'VideoMasks'
  s.swift_version = '5.9'
  s.source_files = '*.swift', 'TVDanmakuVM.{h,mm}', 'TVHTTP.{h,mm}'
  s.public_header_files = 'TVDanmakuVM.h', 'TVHTTP.h'
  s.dependency 'React-RCTNetwork'
  s.dependency 'ExpoModulesCore'
  s.dependency 'React-jsi'
  s.dependency 'hermes-engine'
  bridge = File.expand_path('../../../../tauri/mobile/ios/Bridge', __dir__)
  swift_includes = %Q[$(inherited) "#{bridge}"]
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++20',
    'SWIFT_INCLUDE_PATHS' => swift_includes
  }
  config = File.expand_path('../../../ios/PlaybackLinkFlags.json', __dir__)
  app_settings = File.file?(config) ? JSON.parse(File.read(config)) : {}
  s.user_target_xcconfig = app_settings.merge('SWIFT_INCLUDE_PATHS' => swift_includes)
end
