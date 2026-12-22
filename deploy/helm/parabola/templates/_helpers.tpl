{{/*
Validate chart values before any resource is rendered.
*/}}
{{- define "parabola.validate" -}}
{{- $root := . -}}
{{- $enabled := 0 -}}
{{- if .Values.store.file.enabled -}}{{- $enabled = add $enabled 1 -}}{{- end -}}
{{- if .Values.store.postgres.enabled -}}{{- $enabled = add $enabled 1 -}}{{- end -}}
{{- if .Values.store.remote.enabled -}}{{- $enabled = add $enabled 1 -}}{{- end -}}
{{- if ne (int $enabled) 1 -}}
{{- fail "store.file.enabled, store.postgres.enabled, and store.remote.enabled: exactly one store mode must be enabled" -}}
{{- end -}}

{{- range $path := list
  "api.token"
  "api.secret"
  "api.password"
  "api.signerKey"
  "api.auth.token"
  "api.auth.secret"
  "api.auth.password"
  "api.auth.signerKey"
  "worker.token"
  "worker.secret"
  "worker.password"
  "worker.signerKey"
  "storeServer.token"
  "storeServer.secret"
  "storeServer.password"
  "storeServer.auth.token"
  "storeServer.auth.secret"
  "storeServer.auth.password"
  "store.file.token"
  "store.file.password"
  "store.postgres.token"
  "store.postgres.password"
  "store.postgres.url"
  "store.postgres.connectionString"
  "store.remote.token"
  "store.remote.password"
-}}
{{- $parts := splitList "." $path -}}
{{- $value := $root.Values -}}
{{- $exists := true -}}
{{- range $part := $parts -}}
{{- if and $exists (kindIs "map" $value) (hasKey $value $part) -}}
{{- $value = get $value $part -}}
{{- else -}}
{{- $exists = false -}}
{{- end -}}
{{- end -}}
{{- if $exists -}}
{{- fail (printf "inline secret values are not allowed in values: %s; reference an existing Kubernetes Secret instead" $path) -}}
{{- end -}}
{{- end -}}

{{- if .Values.store.postgres.enabled -}}
{{- if not .Values.store.postgres.existingSecret -}}
{{- fail "store.postgres.existingSecret is required when the postgres store is enabled" -}}
{{- end -}}
{{- if not .Values.store.postgres.urlKey -}}
{{- fail "store.postgres.urlKey is required when the postgres store is enabled" -}}
{{- end -}}
{{- end -}}

{{- if .Values.store.remote.enabled -}}
{{- if not .Values.store.remote.url -}}
{{- fail "store.remote.url is required when the remote store is enabled" -}}
{{- end -}}
{{- if not .Values.store.remote.existingSecret -}}
{{- fail "store.remote.existingSecret is required when the remote store is enabled" -}}
{{- end -}}
{{- if not .Values.store.remote.tokenKey -}}
{{- fail "store.remote.tokenKey is required when the remote store is enabled" -}}
{{- end -}}
{{- end -}}

{{- if .Values.api.ingress.enabled -}}
{{- if eq (len .Values.api.ingress.hosts) 0 -}}
{{- fail "api.ingress.hosts must contain at least one host when api.ingress.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- if and (not .Values.store.remote.enabled) .Values.storeServer.ingress.enabled -}}
{{- if eq (len .Values.storeServer.ingress.hosts) 0 -}}
{{- fail "storeServer.ingress.hosts must contain at least one host when storeServer.ingress.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- if .Values.worker.enabled -}}
{{- if and (not .Values.worker.arc.enabled) (not .Values.worker.stellar.enabled) -}}
{{- fail "worker requires at least one of worker.arc.enabled or worker.stellar.enabled" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "parabola.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "parabola.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "parabola.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "parabola.labels" -}}
helm.sh/chart: {{ include "parabola.chart" . }}
app.kubernetes.io/name: {{ include "parabola.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "parabola.selectorLabels" -}}
app.kubernetes.io/name: {{ include "parabola.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "parabola.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "parabola.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "parabola.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{- define "parabola.storeServerEnabled" -}}
{{- if not .Values.store.remote.enabled -}}true{{- end -}}
{{- end -}}

{{- define "parabola.storeClaimName" -}}
{{- if .Values.store.file.existingClaim -}}
{{- .Values.store.file.existingClaim -}}
{{- else -}}
{{- printf "%s-store-data" (include "parabola.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "parabola.storeMountPath" -}}
{{- default "/var/lib/parabola" .Values.store.file.mountPath -}}
{{- end -}}
