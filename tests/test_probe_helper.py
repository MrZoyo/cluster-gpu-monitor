"""Exercise the debug probe locally with a synthetic GPU."""
import os
import subprocess
from pathlib import Path

from gpumon.collector.parse import parse_probe

ROOT = Path(__file__).resolve().parents[1]


def test_debug_helper_produces_parseable_metrics_and_rejects_invalid_inputs(tmp_path):
    ssh = tmp_path / "ssh"
    ssh.write_text("#!/bin/sh\nexec bash -s\n")
    ssh.chmod(0o755)
    smi = tmp_path / "nvidia-smi"
    smi.write_text("""#!/bin/sh
case "$1" in
  --query-gpu=*) echo '0,GPU-test,Test GPU,80,20,1000,8000,40,120' ;;
  --query-compute-apps=*) echo 'GPU-test,123,1000' ;;
  *) exit 1 ;;
esac
""")
    smi.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "XDG_RUNTIME_DIR": str(tmp_path)}

    def run(*args):
        return subprocess.run(["bash", ROOT / "scripts/probe_one.sh", *args], env=env,
                              capture_output=True, text=True, timeout=5)

    for args in [["-oProxyCommand=bad"], ["host", "bad"], ["host", "1", "bad;command"]]:
        invalid = run(*args)
        assert invalid.returncode == 2 and not invalid.stdout
    result = run("example-node", "1", "nvidia")
    assert result.returncode == 0, result.stderr
    probe = parse_probe("example-node", result.stdout)
    assert probe.ok and probe.apps_ok, probe.error
    assert probe.gpus[0].util_gpu == 80
    assert probe.procs[0].gpu_uuid == probe.gpus[0].uuid == "GPU-test"
