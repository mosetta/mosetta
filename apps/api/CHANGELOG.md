# @mosetta/api

## 0.0.48

- Verify bound palette files on retry and record the accepted build for catalogue recovery.

## 0.0.46

- Publish the platform application under the primary system project.

## 0.0.45

- Build the code publication action with the standalone event emitter.

## 0.0.18

- Build against framework `0.0.39` (`esbuild` passive factory toolchain).

## 0.0.17

- Replace unnamed FIFO draft queue with named draft channels (`<channel>-v<rev>`, `POOL_CHANNELS_MAX = 50`), source metadata (`github-pr`, `gitlab-mr`, `agent`, `local`, `ci`), and automatic cleanup of replaced revisions and tail channels.

## 0.0.16

- Build against framework 0.0.37 and portable host wiring.

## 0.0.15

- Authorize code publication, build jobs and project operations through installation identity and current source permissions.
