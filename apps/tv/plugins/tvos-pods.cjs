const { withPodfile } = require("expo/config-plugins");

// pnpm resolves react-native/package.json to the real react-native-tvos
// directory. Pods that look up the alias need the app's node_modules.
module.exports = config => withPodfile(config, mod => {
  const hint = "ENV['REACT_NATIVE_NODE_MODULES_DIR'] ||= File.expand_path('../node_modules', __dir__)";
  if (!mod.modResults.contents.includes(hint)) {
    mod.modResults.contents = hint + "\n" + mod.modResults.contents;
  }
  return mod;
});
