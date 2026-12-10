Pod::Spec.new do |s|
  s.name = 'TVRuleFiles'
  s.version = '0.1.0'
  s.summary = 'User-initiated rules file transfers for Apple TV'
  s.homepage = 'https://github.com/RealJosephus/mediamanager-client'
  s.source = { :git => s.homepage + '.git' }
  s.authors = 'MediaManager contributors'
  s.license = { :type => 'GPL-3.0-or-later' }
  s.platforms = { :tvos => '16.4' }
  s.static_framework = true
  s.swift_version = '5.9'
  s.source_files = '*.swift'
  s.resource_bundles = { 'TVRuleFiles' => ['Rules.html'] }
  s.frameworks = 'Network', 'UIKit'
  s.dependency 'ExpoModulesCore'
end
