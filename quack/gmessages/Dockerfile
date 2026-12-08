FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/quack-gmessages .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata && adduser -D -u 1000 gmessages
COPY --from=build /out/quack-gmessages /usr/local/bin/quack-gmessages
USER 1000:1000
WORKDIR /data
EXPOSE 8090
ENTRYPOINT ["/usr/local/bin/quack-gmessages"]
