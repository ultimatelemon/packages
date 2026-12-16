FROM node:26-alpine AS build
WORKDIR /repo
COPY . .
RUN npm ci --workspace @ultimatelemon-eu/ui
RUN npm run build-storybook --workspace @ultimatelemon-eu/ui -- --quiet -o /storybook

# Runs as uid 101 on port 8080: the cluster does not run root containers.
FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY --from=build /storybook /usr/share/nginx/html
