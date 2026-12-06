# Image with no ENTRYPOINT and no CMD: the user's command is the only command.
FROM busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
ARG VERSION=v1
LABEL org.e2e.version=$VERSION
ENTRYPOINT []
CMD []
