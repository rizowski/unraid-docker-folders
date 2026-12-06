# Image that declares a port with EXPOSE, so inspect lists it in Config.ExposedPorts.
# Docker refuses a create body that holds ExposedPorts and a container: network mode.
FROM busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
ARG VERSION=v1
LABEL org.e2e.version=$VERSION
EXPOSE 8080
# PID 1 must handle TERM, or every stop waits out the 30 s grace period.
CMD ["sh", "-c", "trap 'exit 0' TERM; sleep 3600 & wait"]
