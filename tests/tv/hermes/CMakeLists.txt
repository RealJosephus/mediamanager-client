cmake_minimum_required(VERSION 3.24)
project(TVPluginTests LANGUAGES C CXX)
include(FetchContent)

get_filename_component(rn "${CMAKE_CURRENT_LIST_DIR}/../../../apps/tv/node_modules/react-native" REALPATH)
file(STRINGS "${rn}/sdks/.hermesv1version" hermes_tag LIMIT_COUNT 1)
set(JSI_DIR "${rn}/ReactCommon/jsi" CACHE PATH "Release JSI headers")
set(HERMES_ENABLE_TEST_SUITE OFF CACHE BOOL "")
set(HERMES_ENABLE_DEBUGGER OFF CACHE BOOL "")
FetchContent_Declare(hermes
  URL "https://codeload.github.com/facebook/hermes/tar.gz/refs/tags/${hermes_tag}"
  URL_HASH SHA256=3b40de638bb564005618d2fdadb8c0772358fc132fbf506060275fb3cb8891e3
  DOWNLOAD_EXTRACT_TIMESTAMP TRUE)
FetchContent_MakeAvailable(hermes)

add_executable(tv-plugin-vm ../danmaku-vm.cpp)
target_compile_features(tv-plugin-vm PRIVATE cxx_std_20)
target_compile_definitions(tv-plugin-vm PRIVATE STATIC_HERMES JSI_STATIC)
target_link_libraries(tv-plugin-vm PRIVATE hermesvm_a jsi)
