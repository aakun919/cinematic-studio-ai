# Third-Party Notices

Cinematic Studio AI bundles the following third-party executables as
separate processes (sidecars). They are invoked as standalone programs;
no code from them is linked into the application itself.

## ffprobe (FFmpeg)

- What: `ffprobe`, used for media probing (duration, streams, dimensions).
- macOS build: FFmpeg 9.1, arm64, from https://ffmpeg.martin-riedl.de
  (pinned URL and SHA-256 in `scripts/fetch-ffprobe.sh`).
- Linux build: FFmpeg n8.1.4 LGPL build from BtbN FFmpeg-Builds
  (pinned tag and SHA-256 in `scripts/fetch-ffprobe.sh`).

The macOS build includes components licensed under the GNU General
Public License version 3 (GPLv3). FFmpeg itself is licensed under the
LGPLv2.1+ (or GPLv2+ when GPL components are enabled); the full license
texts are available at https://www.ffmpeg.org/legal.html and
https://www.gnu.org/licenses/gpl-3.0.html.

The corresponding source code for FFmpeg is available from the FFmpeg
project at https://ffmpeg.org/download.html (git: https://git.ffmpeg.org/ffmpeg.git).
The macOS build's source and build details are provided by its builder
at https://ffmpeg.martin-riedl.de.

Planned change: before any public distribution, the macOS ffprobe will
be replaced with a self-built LGPL configuration (built from the pinned
FFmpeg source without `--enable-gpl`; ffprobe is analysis-only and does
not need GPL components such as x264), so that distribution does not
carry GPL source-provision obligations.

## whisper-cli (whisper.cpp)

- What: `whisper-cli`, used for speech transcription.
- Source: https://github.com/ggerganov/whisper.cpp
- License: MIT.

## Bun runtime (MCP sidecar)

- What: the `cinematic-mcp` sidecar is a single-file executable compiled
  with Bun (https://bun.sh).
- License: MIT (Bun itself; the compiled binary embeds the Bun runtime).
