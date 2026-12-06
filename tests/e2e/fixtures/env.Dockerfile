# Image with defaults in its environment and a healthcheck. IMG_DEFAULT changes
# between versions, IMG_ONLY_<version> exists in one version only.
FROM busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
ARG VERSION=v1
LABEL org.e2e.version=$VERSION
ENV IMG_DEFAULT=$VERSION
ENV IMG_ONLY_$VERSION=1
HEALTHCHECK --interval=30s --timeout=3s CMD true
# PID 1 must handle TERM, or every stop waits out the 30 s grace period.
CMD ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]
