import ExpoModulesCore
import UIKit

@MainActor
private final class RuleFileDialog: NSObject, UIAdaptivePresentationControllerDelegate {
    let id: String
    private let alert: UIAlertController
    private var server: RuleFileServer?
    private var completion: (([String: String]) -> Void)?

    init(id: String, importing: Bool, completion: @escaping ([String: String]) -> Void) {
        self.id = id
        self.completion = completion
        alert = UIAlertController(title: importing ? "Import rules file" : "Export rules file",
                                  message: "Opening a local transfer… Allow local network access if prompted.", preferredStyle: .alert)
        super.init()
    }

    func present(from presenter: UIViewController, text: String?, regex: Bool, recover: Bool) {
        let cancelAction = UIAlertAction(title: "Cancel transfer", style: .cancel) { [weak self] _ in self?.cancel() }
        alert.addAction(cancelAction)
        alert.preferredAction = cancelAction
        if text == nil && recover {
            alert.addAction(UIAlertAction(title: "Restore last TV export", style: .default) { [weak self] _ in
                self?.finish(["status": "restore"])
            })
        }
        presenter.present(alert, animated: true) { [weak self] in
            guard let self, self.completion != nil else { return }
            guard alert.viewIfLoaded?.window != nil, UIApplication.shared.applicationState == .active else { cancel(); return }
            do {
                let server = try RuleFileServer(text: text, regex: regex)
                self.server = server
                var opened = false
                server.ready = { [weak self] url, code in
                    opened = true
                    let instructions = "Open \(url) in a browser on the same trusted local network.\n\nPairing code: \(code)\n\nExpires in \(RuleFileServer.lifetimeMinutes) minutes."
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
                let reason = "Could not open the transfer. Connect the TV to Wi-Fi or Ethernet and allow local network access."
                // A cached export can still be recovered on a disconnected TV.
                if recover { message(reason) }
                else { finish(["status": "failed", "message": reason]) }
            }
        }
        alert.presentationController?.delegate = self
    }

    private func message(_ text: String, announcement: String? = nil) {
        alert.message = text
        UIAccessibility.post(notification: .announcement, argument: announcement ?? text)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { cancel() }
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
        AsyncFunction("transfer") { (id: String, regex: Bool, text: String?, recover: Bool, promise: Promise) in
            MainActor.assumeIsolated {
                guard self.dialog == nil, UIApplication.shared.applicationState == .active,
                      let presenter = self.appContext?.utilities?.currentViewController(),
                      presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil,
                      !presenter.isBeingPresented, !presenter.isBeingDismissed else {
                    promise.reject("ERR_TRANSFER_UNAVAILABLE", "Cannot present the rules file transfer.")
                    return
                }
                let dialog = RuleFileDialog(id: id, importing: text == nil) { [weak self] result in
                    self?.dialog = nil
                    promise.resolve(result)
                }
                self.dialog = dialog
                dialog.present(from: presenter, text: text, regex: regex, recover: recover)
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
