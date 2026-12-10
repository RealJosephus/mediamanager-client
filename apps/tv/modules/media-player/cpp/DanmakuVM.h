#pragma once

#include <hermes/hermes.h>
#include <jsi/jsi.h>
#include <stdexcept>

namespace mediamanager {
// One private heap per enabled provider. The only interface is a JSON mailbox.
class DanmakuVM {
    std::unique_ptr<facebook::hermes::HermesRuntime> runtime;
    struct Deadline {
        facebook::hermes::IHermes *engine;
        explicit Deadline(facebook::jsi::Runtime &rt)
            : engine(facebook::jsi::castInterface<facebook::hermes::IHermes>(&rt)) { engine->watchTimeLimit(12000); }
        ~Deadline() { engine->unwatchTimeLimit(); }
    };
public:
    explicit DanmakuVM(std::string program) {
        namespace jsi = facebook::jsi;
        namespace engine = facebook::hermes;
        auto api = jsi::castInterface<engine::IHermesRootAPI>(engine::makeHermesRootAPI());
        if (!api->isHermesBytecode(reinterpret_cast<const uint8_t *>(program.data()), program.size()))
            throw std::invalid_argument("Invalid plugin bytecode");
        auto config = engine::hardenedHermesRuntimeConfig().rebuild();
        config.withMicrotaskQueue(true);
        runtime = engine::makeHermesRuntime(config.build());
        Deadline deadline(*runtime);
        try {
            runtime->evaluateJavaScript(std::make_shared<jsi::StringBuffer>(std::move(program)), "danmaku.hbc");
        } catch (const jsi::JSError &) {
            // JSError owns a JS value and must be released before its runtime.
            throw std::runtime_error("Cannot initialize comment plugin");
        }
    }

    std::string exchange(const std::string &message) {
        auto &rt = *runtime;
        Deadline deadline(rt);
        rt.global().getPropertyAsFunction(rt, "tvReceive").call(rt, facebook::jsi::String::createFromUtf8(rt, message));
        rt.drainMicrotasks();
        return rt.global().getPropertyAsFunction(rt, "tvDrain").call(rt).asString(rt).utf8(rt);
    }
};
}
