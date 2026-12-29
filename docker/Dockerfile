# The nginx and redis-server binaries are the unmodified ones from the official
# images. Only the clock they read is replaced, by preloading fakeclock.so.
ARG NGINX_IMAGE=nginx:1.28-alpine
ARG REDIS_IMAGE=redis:8-alpine

FROM ${NGINX_IMAGE} AS shim
RUN apk add --no-cache gcc musl-dev
COPY fakeclock.c /
RUN gcc -O2 -Wall -Wextra -Werror -shared -fPIC -o /fakeclock.so /fakeclock.c

FROM ${NGINX_IMAGE} AS nginx-fakeclock
COPY --from=shim /fakeclock.so /fakeclock.so
ENTRYPOINT []
CMD ["env", "LD_PRELOAD=/fakeclock.so", "FAKECLOCK_FILE=/shared/clock", "nginx", "-c", "/shared/nginx.conf"]

FROM ${REDIS_IMAGE} AS redis-fakeclock
COPY --from=shim /fakeclock.so /fakeclock.so
ENTRYPOINT []
CMD ["env", "LD_PRELOAD=/fakeclock.so", "FAKECLOCK_FILE=/shared/clock", "redis-server", "--save", "", "--appendonly", "no", "--maxmemory", "128mb"]
