# syntax=docker/dockerfile:1.6

# ---- Build stage: compile the React app ----
FROM node:24-alpine AS build
WORKDIR /app

# The site serves Team Login, and Terminal sends every signed-out visit to it. Without these
# settings the image would serve the old staff launcher with the staff API switched off, which
# locks everyone out of Terminal, so the build stops here instead. There is no default on purpose.
ARG VITE_TEAM_PORTAL_ENABLED
ARG VITE_TEAM_FIREBASE_API_KEY
ARG VITE_TEAM_FIREBASE_TENANT
RUN if [ "$VITE_TEAM_PORTAL_ENABLED" != true ] || [ -z "$VITE_TEAM_FIREBASE_API_KEY" ] || [ -z "$VITE_TEAM_FIREBASE_TENANT" ]; then \
      echo 'Team Login build settings are missing. Pass --build-arg VITE_TEAM_PORTAL_ENABLED=true and the' \
        'VITE_TEAM_FIREBASE_TENANT and VITE_TEAM_FIREBASE_API_KEY build arguments.' \
        'scripts/team-login-production-image.py passes all three; see ops/team-login/README.md.' >&2; \
      exit 1; \
    fi

COPY staff-service/scripts/patch-firestore-init.mjs ./staff-service/scripts/
COPY package*.json ./
RUN npm ci

COPY index.html sign.html staff.html vite.config.ts tsconfig*.json tailwind.config.js postcss.config.js ./
COPY src ./src
COPY public ./public
COPY server/team-access.* ./server/
COPY staff-service/destinations.json ./staff-service/
RUN npm run build

# ---- Runtime stage: Node server ----
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

# The marketing routes use only built-in Node modules. Solaria Sign needs
# pdf-lib and the Firestore and Cloud Storage clients, which authenticate
# as the Cloud Run service identity rather than with a key file.
COPY staff-service/scripts/patch-firestore-init.mjs ./staff-service/scripts/
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY server ./server
COPY staff-service/package*.json ./staff-service/
RUN npm ci --prefix staff-service --omit=dev && npm cache clean --force
COPY staff-service/owner-setup.js staff-service/api.js staff-service/http-error.js staff-service/provider.js staff-service/invitations.js staff-service/session.js staff-service/terminal-handoff.js staff-service/hosted-terminal.js staff-service/terminal-admin.js staff-service/join.js staff-service/identity.js staff-service/verifier.js staff-service/destinations.json ./staff-service/
ARG VITE_TEAM_FIREBASE_API_KEY
ARG VITE_TEAM_FIREBASE_TENANT
# The build stage only finishes with the portal enabled. The server refuses to start if the
# service's tenant differs from the one the sign-in page was built for (see server/index.js).
ENV TEAM_PORTAL_ENABLED=true
ENV TEAM_BROWSER_API_KEY=$VITE_TEAM_FIREBASE_API_KEY
ENV TEAM_BROWSER_TENANT=$VITE_TEAM_FIREBASE_TENANT

# ZIP build contexts can supply owner-only modes. The server runs as node.
RUN chmod a+r package*.json staff-service/*.json staff-service/*.js && chmod -R a+rX server dist

EXPOSE 8080
USER node
CMD ["node", "server/index.js"]
