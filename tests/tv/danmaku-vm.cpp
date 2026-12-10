// Standalone interface to the same VM embedded in both TV modules.
#include "../../apps/tv/modules/media-player/cpp/DanmakuVM.h"
#include <fstream>
#include <iostream>
#include <iterator>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    try {
        std::ifstream file(argv[1], std::ios::binary);
        std::string program{std::istreambuf_iterator<char>(file), {}};
        mediamanager::DanmakuVM vm(std::move(program));
        for (std::string message; std::getline(std::cin, message);)
            std::cout << vm.exchange(message) << std::endl;
    } catch (const std::exception &error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
