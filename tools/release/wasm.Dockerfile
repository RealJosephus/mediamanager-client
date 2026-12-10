ARG EMSDK_IMAGE
FROM ${EMSDK_IMAGE}
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    autoconf automake libtool pkg-config ninja-build python3-venv && \
    python3 -m venv /opt/mm-meson && /opt/mm-meson/bin/pip install --no-cache-dir meson==1.5.2 && \
    rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/mm-meson/bin:${PATH}"
