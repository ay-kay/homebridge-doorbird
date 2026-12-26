#!/bin/bash
# FFmpeg for the simulator tests. The plugin lets FFmpeg listen on the controller's own port number, which is taken when both run on one machine, so we
# drop that option and leave everything else as it is.
shopt -s extglob
exec "$SIM_FFMPEG" "${@/&localrtcpport=+([0-9])/}"
