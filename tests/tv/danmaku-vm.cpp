// Standalone interface to the same VM embedded in both TV modules.
#include "../../apps/tv/modules/media-player/cpp/DanmakuVM.h"
#include <fstream>
#include <iostream>
#include <iterator>
#include <map>

static std::unique_ptr<mediamanager::DanmakuVM> openVM(const std::string &path) {
    std::ifstream file(path, std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open bytecode image");
    std::string program{std::istreambuf_iterator<char>(file), {}};
    return std::make_unique<mediamanager::DanmakuVM>(std::move(program));
}

// Model Expo's process-wide collection of independent SharedObjects.
static void runInstances() {
    std::map<std::string, std::unique_ptr<mediamanager::DanmakuVM>> instances;
    for (std::string line; std::getline(std::cin, line);) {
        const auto first = line.find('\t'), second = line.find('\t', first + 1);
        if (first == std::string::npos || second == std::string::npos) throw std::runtime_error("Invalid command");
        const auto method = line.substr(0, first), id = line.substr(first + 1, second - first - 1);
        const auto payload = line.substr(second + 1);
        std::string result;
        if (method == "open" && !instances.count(id)) instances.emplace(id, openVM(payload));
        else if (method == "exchange") result = instances.at(id)->exchange(payload);
        else if (method != "release" || !instances.erase(id)) throw std::runtime_error("Invalid instance");
        std::cout << result << std::endl;
    }
    if (!instances.empty()) throw std::runtime_error("Unreleased instances");
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    try {
        if (std::string(argv[1]) == "--instances") runInstances();
        else {
            auto vm = openVM(argv[1]);
            for (std::string message; std::getline(std::cin, message);)
                std::cout << vm->exchange(message) << std::endl;
        }
    } catch (const std::exception &error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
