// SPDX-License-Identifier: GPL-3.0-or-later
package dev.mediamanager.playback;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.ServiceInfo;
import android.os.Binder;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/** Runs inside the installed Tauri APK. The emulator deliberately has no headset runtime. */
public final class HeadsetHandoff extends Instrumentation {
    private static void require(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        int result = Activity.RESULT_CANCELED;
        try {
            exercise(report);
            report.putString("result", "headset-handoff-verified");
            result = Activity.RESULT_OK;
        } catch (Throwable error) {
            report.putString("failure", android.util.Log.getStackTraceString(error));
        }
        finish(result, report);
    }

    private static WebView webview(View node) {
        if (node instanceof WebView && node.isShown()) return (WebView)node;
        if (node instanceof ViewGroup) {
            ViewGroup group = (ViewGroup)node;
            for (int i = 0; i < group.getChildCount(); ++i) {
                WebView found = webview(group.getChildAt(i));
                if (found != null) return found;
            }
        }
        return null;
    }

    private static boolean hideSurface(View node) {
        if (node instanceof PlaybackSurface) {
            node.setVisibility(View.INVISIBLE);
            return true;
        }
        if (node instanceof ViewGroup) {
            ViewGroup group = (ViewGroup)node;
            for (int i = 0; i < group.getChildCount(); ++i)
                if (hideSurface(group.getChildAt(i))) return true;
        }
        return false;
    }

    private String ready(Activity panel) throws Exception {
        long deadline = SystemClock.uptimeMillis() + 20000;
        while (SystemClock.uptimeMillis() < deadline) {
            AtomicReference<String> result = new AtomicReference<>();
            CountDownLatch completed = new CountDownLatch(1);
            runOnMainSync(() -> {
                WebView page = webview(panel.getWindow().getDecorView());
                if (panel.isFinishing() || panel.isDestroyed() || !panel.hasWindowFocus() || page == null) {
                    completed.countDown();
                    return;
                }
                page.evaluateJavascript("document.visibilityState === 'visible' && document.readyState === 'complete' && " +
                    "document.querySelector('button') ? performance.timeOrigin : null", value -> {
                    result.set(value);
                    completed.countDown();
                });
            });
            if (completed.await(2, TimeUnit.SECONDS) && result.get() != null && !"null".equals(result.get())) {
                require(Double.parseDouble(result.get()) > 0, "Invalid WebView navigation origin");
                return result.get();
            }
            SystemClock.sleep(100);
        }
        throw new AssertionError("The installed player's interactive WebView did not regain focus");
    }

    private String evaluate(Activity panel, String script) throws Exception {
        CountDownLatch completed = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        runOnMainSync(() -> webview(panel.getWindow().getDecorView()).evaluateJavascript(script, value -> {
            result.set(value);
            completed.countDown();
        }));
        require(completed.await(5, TimeUnit.SECONDS), "WebView did not reply");
        return result.get();
    }

    private void checkFlatDeadline(Activity panel, Bundle report) throws Exception {
        // The installed Android player gets an ordinary URL with no headset
        // capability. Its expiration must still close the paused decoder.
        evaluate(panel, "window.leaseResult=null; (async()=>{" +
            "const invoke=window.__TAURI_INTERNALS__.invoke;" +
            "const media={url:'http://127.0.0.1:17823/lease.mkv',title:'Timed movie',seconds:4,paused:true};" +
            "const read=()=>invoke('playback_status'),wait=ms=>new Promise(r=>setTimeout(r,ms));" +
            "const ready=async(seconds,until)=>{while(Date.now()<until){const s=await read();" +
            "if(s.trackRevision>0&&s.paused&&!s.buffering&&s.timeAvailable&&s.duration>0&&Math.abs(s.time-seconds)<0.3)return s;" +
            "await wait(100);}throw Error('flat decoder unavailable');};" +
            "if(await invoke('stop')!==null)throw Error('idle stop returned a clock');" +
            "const playingUntil=Date.now()+15000;" +
            "await invoke('open_network',{media:{...media,expiresAtMs:playingUntil}});" +
            "const active=await ready(4,playingUntil);" +
            "const stops=await Promise.all([invoke('stop'),invoke('stop')]);" +
            "const once=stops.filter(clock=>clock!==null);" +
            "if(once.length!==1||once[0].trackRevision!==active.trackRevision||!once[0].paused||" +
            "Math.abs(once[0].time-active.time)>0.05)throw Error('concurrent stops returned '+JSON.stringify(stops));" +
            "for(const detached of [false,true]){" +
            "const obsolete=Date.now()+10000,until=Date.now()+(detached?20000:15000);" +
            "if(detached)await invoke('open_network',{media:{...media,seconds:1,expiresAtMs:obsolete}});" +
            "await invoke('open_network',{media:{...media,expiresAtMs:until}});" +
            "const before=await ready(4,until);" +
            "if(before.immersiveAvailable)throw Error('unexpected headset grant');" +
            "for(const invalid of [1,Number.MAX_SAFE_INTEGER+1]){" +
            "const result=await invoke('open_network',{media:{...media,expiresAtMs:invalid}})" +
            ".then(()=>false,e=>String(e).includes('expired'));" +
            "if(!result||(await read()).trackRevision!==before.trackRevision)throw Error('invalid grant replaced playback');}" +
            "if(detached){window.leaseResult='hide';" +
            "while((await read()).trackRevision&&Date.now()<obsolete)await wait(100);" +
            "const hidden=await read();" +
            "if(Date.now()>=obsolete||hidden.trackRevision||hidden.title!==media.title||hidden.networkPlaybackError)" +
            "throw Error('surface did not suspend before the retired deadline '+JSON.stringify(hidden));" +
            "window.leaseResult=null;await wait(Math.max(0,obsolete-Date.now())+200);" +
            "const suspended=await read();" +
            "if(suspended.trackRevision||suspended.title!==media.title||suspended.networkPlaybackError)" +
            "throw Error('retired grant changed the suspended decoder '+JSON.stringify(suspended));}" +
            "await wait(Math.max(0,until-Date.now())+300);" +
            "const after=await read();" +
            "if(after.networkPlaybackError!=='expired'||after.title||after.trackRevision||!after.paused||" +
            "Math.abs(after.time-before.time)>0.05)throw Error('expiration clock lost');" +
            "const final=await invoke('stop');" +
            "if(final.trackRevision!==before.trackRevision||final.time!==after.time||!final.paused||" +
            "final.duration!==before.duration)throw Error('lost final sample');" +
            "if((await read()).networkPlaybackError)throw Error('expired grant retained');" +
            "const again=await invoke('stop');" +
            "if(again!==null)throw Error('expired stop returned a second clock '+JSON.stringify(again));}" +
            "})().then(()=>window.leaseResult='released',e=>window.leaseResult=String(e));void 0");
        long deadline = SystemClock.uptimeMillis() + 60000;
        boolean hidden = false;
        while (SystemClock.uptimeMillis() < deadline) {
            String result = evaluate(panel, "window.leaseResult");
            if ("\"hide\"".equals(result)) {
                if (!hidden) runOnMainSync(() -> require(hideSurface(panel.getWindow().getDecorView()), "No native movie surface"));
                hidden = true;
            } else if (result != null && !"null".equals(result)) {
                require("\"released\"".equals(result), "Flat playback deadline failed: " + result);
                require(hidden, "Did not detach the authorized decoder");
                report.putString("flatDeadline", "released");
                return;
            }
            SystemClock.sleep(150);
        }
        throw new AssertionError("Flat network playback timed out");
    }

    private void exercise(Bundle report) throws Exception {
        Context target = getTargetContext();
        String id = target.getPackageName();
        PackageManager manager = target.getPackageManager();
        ComponentName main = new ComponentName(id, id + ".MainActivity");
        ActivityInfo panelInfo = manager.getActivityInfo(main, 0);
        ActivityInfo headset = manager.getActivityInfo(new ComponentName(target, QuestActivity.class), 0);
        ServiceInfo service = manager.getServiceInfo(new ComponentName(target, QuestStreamService.class), 0);
        require(!headset.exported && !service.exported && panelInfo.processName.equals(service.processName) &&
            (id + ":immersive").equals(headset.processName), "Unexpected installed process boundaries");
        Intent flat = new Intent(Intent.ACTION_MAIN).setPackage(id)
            .addCategory(Intent.CATEGORY_LAUNCHER).addCategory("com.oculus.intent.category.2D");
        Intent immersive = new Intent(Intent.ACTION_MAIN).setPackage(id)
            .addCategory("com.oculus.intent.category.VR").addCategory("org.khronos.openxr.intent.category.IMMERSIVE_HMD");
        for (Intent candidate : new Intent[] {flat, immersive}) {
            java.util.List<ResolveInfo> matches = manager.queryIntentActivities(candidate, PackageManager.MATCH_DEFAULT_ONLY);
            String expected = candidate == flat ? panelInfo.name : headset.name;
            require(matches.size() == 1 && expected.equals(matches.get(0).activityInfo.name),
                "Installed Horizon OS entry did not resolve uniquely to " + expected);
        }
        int changes = ActivityInfo.CONFIG_ORIENTATION | ActivityInfo.CONFIG_SCREEN_SIZE | ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE |
            ActivityInfo.CONFIG_SCREEN_LAYOUT | ActivityInfo.CONFIG_UI_MODE | ActivityInfo.CONFIG_DENSITY;
        require((headset.configChanges & changes) == changes && headset.screenOrientation == ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE,
            "The immersive activity may restart during display handoff");
        report.putString("panel", panelInfo.name);
        report.putString("immersive", headset.name);
        Activity panel = startActivitySync(new Intent(Intent.ACTION_MAIN).setComponent(main)
            .addCategory(Intent.CATEGORY_LAUNCHER).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        String navigation = ready(panel);
        String capabilities = QuestActivity.computeCapabilities();
        require(capabilities.contains("FP16 arithmetic ") && capabilities.contains("Android hardware buffer extension yes"),
            "The installed OpenXR library cannot inspect Vulkan buffers");
        report.putInt("panelPid", Process.myPid());
        try (ServerSocket guard = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            guard.setSoTimeout(250);
            String first = null;
            for (int attempt = 0; attempt < 2; ++attempt) {
                Bundle source = new Bundle();
                String address = "http://127.0.0.1:" + guard.getLocalPort();
                source.putString("url", address + "/movie?private=movie");
                source.putString("subtitleSource", "{\"url\":\"" + address + "/caption?private=caption" + "\"}");
                double position = attempt == 0 ? 12.375 : 0;
                QuestStreamLease.Clock initial = new QuestStreamLease.Clock(position, 60, true, false);
                CountDownLatch released = new CountDownLatch(1);
                AtomicInteger outcome = new AtomicInteger(-1), caller = new AtomicInteger(), samples = new AtomicInteger();
                QuestStreamLease lease = new QuestStreamLease(source, System.currentTimeMillis() + 30000, initial,
                    new QuestStreamLease.Listener() {
                        public void sampled(QuestStreamLease session) { samples.incrementAndGet(); }
                        public void finished(QuestStreamLease session, int code) {
                            caller.set(Binder.getCallingPid());
                            outcome.set(code);
                            released.countDown();
                        }
                    });
                Intent request = new Intent(panel, QuestActivity.class).putExtra("position", position)
                    .putExtra("duration", 60.0).putExtra("paused", true).putExtra("width", 8192)
                    .putExtra("height", 4096).putExtra("packing", 1).putExtra("projection", 2)
                    .putExtra("subtitleTrack", 1).putExtra("subtitleDistanceMetres", 2f);
                lease.attachTo(request);
                String key = request.getStringExtra(QuestStreamLease.EXTRA);
                require(key != null && !key.equals(first) && request.getData() == null && !request.hasExtra("url") &&
                    !request.hasExtra("subtitleSource"), "The movie must use a fresh, opaque handoff");
                first = key;
                runOnMainSync(() -> panel.startActivity(request));
                require(released.await(25, TimeUnit.SECONDS), "No return from the installed immersive activity");
                require(caller.get() > 0 && caller.get() != Process.myPid(), "The decoder ran in the library process");
                require(outcome.get() == QuestStreamLease.VIEW_FAILED && !lease.claimed() && samples.get() == 0,
                    "The missing runtime consumed a stream or retained the service");
                QuestStreamLease.Clock returned = lease.clock();
                require(returned.paused && !returned.ended && returned.time == position && returned.duration == 60,
                    "The real activity changed the final playback clock");
                require(navigation.equals(ready(panel)), "The library reloaded after the headset returned");
                require(new QuestStreamLease.Client(lease, () -> {}).open() == null, "Replayed a released handoff");
                report.putInt("decoderPid" + attempt, caller.get());
            }
            try (Socket unexpected = guard.accept()) {
                throw new AssertionError("An unavailable display requested media or subtitles");
            } catch (SocketTimeoutException expected) { /* Neither URL was used. */ }
        }
        checkFlatDeadline(panel, report);
    }
}
