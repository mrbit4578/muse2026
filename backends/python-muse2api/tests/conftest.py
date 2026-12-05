"""pytest collection rules for the backend test directory.

The files listed below are standalone CLI harnesses, not pytest modules: their
``__main__`` block runs the checks and reads ``sys.argv`` (for example
``python tests/test_vm_wait.py engine.py --assert``). Run them directly.

``collect_ignore`` keeps them out of a directory run. Each file also exposes
``test_cli_harness()``, which re-runs the script in a subprocess, so naming one
explicitly (``pytest tests/test_vm_wait.py``) executes it through pytest.
"""
collect_ignore = [
    "test_media_selection.py",
    "test_muse_video_delivery.py",
    "test_quota_account_binding.py",
    "test_vm_wait.py",
    "test_wake_confirmation.py",
]
