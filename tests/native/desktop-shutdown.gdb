set pagination off
set confirm off
set debuginfod enabled off
set disable-randomization off
set print address off
set print frame-arguments none
set print thread-events off
handle SIGUSR1 SIGUSR2 SIGPIPE SIGPWR nostop noprint pass
run
if $_isvoid($_exitcode)
  python
import os

def report_functions(role, thread):
    thread.switch()
    frame = gdb.newest_frame()
    for depth in range(40):
        if frame is None:
            break
        module = os.path.basename(gdb.solib_name(frame.pc()) or "desktop")
        print(f"{role} #{depth} {module} {frame.name() or '<unresolved>'}", flush=True)
        frame = frame.older()

# Only report module and function names from the test process. Do not retain
# a dump, frame arguments, locals, registers, or process addresses.
fault = gdb.selected_thread()
if fault:
    report_functions("fault", fault)
    for thread in gdb.selected_inferior().threads():
        if thread.num == 1 and thread != fault:
            report_functions("main", thread)
  end
  quit 1
end
