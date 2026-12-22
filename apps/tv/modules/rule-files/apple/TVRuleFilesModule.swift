import ExpoModulesCore
import UIKit

@MainActor
private final class RuleFileDialog {
    let id: String
    private let alert: UIAlertController
    private let labels: RuleFileLabels
    private var server: RuleFileServer?
    private var completion: (([String: String]) -> Void)?

    init(id: String, importing: Bool, labels: RuleFileLabels, completion: @escaping ([String: String]) -> Void) {
        self.id = id
        self.labels = labels
        self.completion = completion
        alert = UIAlertController(title: importing ? labels.importTitle : labels.exportTitle, message: labels.opening, preferredStyle: .alert)
        alert.view.semanticContentAttribute = labels.dir == "rtl" ? .forceRightToLeft : .forceLeftToRight
    }

    func present(from presenter: UIViewController, text: String?, format: String, recover: Bool) {
        // UIKit owns the alert's presentation delegate. The cancel action handles
        // the remote's Menu button as well as an explicit Cancel selection.
        let cancelAction = UIAlertAction(title: labels.cancel, style: .cancel) { [weak self] _ in self?.cancel() }
        alert.addAction(cancelAction)
        alert.preferredAction = cancelAction
        if text == nil && recover {
            alert.addAction(UIAlertAction(title: labels.restore, style: .default) { [weak self] _ in
                self?.finish(["status": "restore"])
            })
        }
        presenter.present(alert, animated: true) { [weak self] in
            guard let self, self.completion != nil else { return }
            guard alert.viewIfLoaded?.window != nil, UIApplication.shared.applicationState == .active else { cancel(); return }
            do {
                let labels = self.labels
                let server = try RuleFileServer(text: text, format: format, labels: labels)
                self.server = server
                var opened = false
                server.ready = { [weak self] url, code in
                    opened = true
                    let instructions = labels.steps
                        .replacingOccurrences(of: "{url}", with: labels.isolate(url))
                        .replacingOccurrences(of: "{code}", with: labels.isolate(code))
                        .replacingOccurrences(of: "{minutes}", with: String(RuleFileServer.lifetimeMinutes))
                    let digits = code.map(String.init).joined(separator: " ")
                    self?.message(instructions, announcement: instructions.replacingOccurrences(of: code, with: digits))
                }
                server.ended = { [weak self] result in
                    guard let self else { return }
                    self.server = nil
                    switch result {
                    case .uploaded(let text): finish(["status": "uploaded", "text": text])
                    case .downloaded: finish(["status": "downloaded"])
                    case .failed(let reason):
                        if recover && !opened { message(reason) }
                        else { finish(["status": "failed", "message": reason]) }
                    }
                }
                try server.start()
            } catch {
                server?.stop()
                server = nil
                let reason = labels.openError
                // A cached export can still be recovered on a disconnected TV.
                if recover { message(reason) }
                else { finish(["status": "failed", "message": reason]) }
            }
        }
    }

    private func message(_ text: String, announcement: String? = nil) {
        alert.message = text
        UIAccessibility.post(notification: .announcement, argument: announcement ?? text)
    }

    func cancel() { finish(["status": "cancelled"]) }

    private func finish(_ result: [String: String]) {
        guard let done = completion else { return }
        completion = nil
        server?.stop()
        server = nil
        if alert.presentingViewController != nil && !alert.isBeingDismissed { alert.dismiss(animated: false) }
        done(result)
    }
}

public final class TVRuleFilesModule: Module {
    @MainActor private var dialog: RuleFileDialog?

    public func definition() -> ModuleDefinition {
        Name("TVRuleFiles")
        AsyncFunction("transfer") { (id: String, format: String, text: String?, recover: Bool, messages: [String: String], promise: Promise) in
            MainActor.assumeIsolated {
                guard self.dialog == nil, UIApplication.shared.applicationState == .active,
                      format == "json" || format == "regex" || (["image", "file"].contains(format) && text == nil && !recover),
                      let json = try? JSONSerialization.data(withJSONObject: messages),
                      let labels = try? JSONDecoder().decode(RuleFileLabels.self, from: json),
                      let presenter = self.appContext?.utilities?.currentViewController(),
                      presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil,
                      !presenter.isBeingPresented, !presenter.isBeingDismissed else {
                    promise.reject("ERR_TRANSFER_UNAVAILABLE", "Cannot present the file transfer.")
                    return
                }
                let dialog = RuleFileDialog(id: id, importing: text == nil, labels: labels) { [weak self] result in
                    self?.dialog = nil
                    promise.resolve(result)
                }
                self.dialog = dialog
                dialog.present(from: presenter, text: text, format: format, recover: recover)
            }
        }.runOnQueue(.main)
        Function("cancel") { (id: String) in
            DispatchQueue.main.async { if self.dialog?.id == id { self.dialog?.cancel() } }
        }
        OnAppEntersBackground { self.closeDialog() }
        OnAppContextDestroys { self.closeDialog() }
        OnDestroy { self.closeDialog() }
    }

    private func closeDialog() {
        if Thread.isMainThread { MainActor.assumeIsolated { dialog?.cancel() } }
        else { DispatchQueue.main.async { self.dialog?.cancel() } }
    }
}
