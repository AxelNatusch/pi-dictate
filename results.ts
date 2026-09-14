import { safeText, type Settings } from "./settings.js";

/** Only bounded, non-transcript evidence survives a recording. Never retain entity/search/extra values. */
export function recordingInfo(settings: Settings) {
  return {
    requestedModel: settings.model ?? "provider default (omitted)", requestedVersion: settings.version ?? "provider default (latest)",
    servedModels: new Set<string>(), speakers: new Set<number>(), channels: new Set<number>(),
    interim: 0, utteranceEnds: 0, speechStarts: 0, entities: 0, searchHits: 0, extraKeys: 0,
  };
}
export type RecordingInfo = ReturnType<typeof recordingInfo>;
export function observeResponse(info: RecordingInfo, message: unknown): string | undefined {
  if (!message || typeof message !== "object") return;
  const msg = message as Record<string, any>;
  if (msg.type === "UtteranceEnd") info.utteranceEnds++;
  if (msg.type === "SpeechStarted") info.speechStarts++;
  if (msg.metadata?.extra && typeof msg.metadata.extra === "object") info.extraKeys = Math.min(200, Object.keys(msg.metadata.extra).length);
  if (msg.type !== "Results") return;
  const meta = msg.metadata;
  if (meta && (meta.model_info || meta.model_uuid) && info.servedModels.size < 32) {
    info.servedModels.add(`${safeText(meta.model_info?.name)} | version ${safeText(meta.model_info?.version)} | UUID ${safeText(meta.model_uuid)}`);
  }
  if (Array.isArray(msg.channel_index) && Number.isInteger(msg.channel_index[0]) && info.channels.size < 32) info.channels.add(msg.channel_index[0]);
  if (msg.is_final !== true) { info.interim++; return; }
  const alternative = msg.channel?.alternatives?.[0];
  if (Array.isArray(alternative?.words)) for (const word of alternative.words) {
    if (Number.isInteger(word?.speaker) && word.speaker >= 0 && info.speakers.size < 1000) info.speakers.add(word.speaker);
  }
  // AsyncAPI uses top-level entities; the feature guide puts them on the alternative.
  // Prefer the schema shape when both exist, rather than counting the same response twice.
  const entities = Array.isArray(msg.entities) ? msg.entities : alternative?.entities;
  if (Array.isArray(entities)) info.entities += entities.length;
  if (Array.isArray(msg.channel?.search)) for (const search of msg.channel.search) if (Array.isArray(search?.hits)) info.searchHits += search.hits.length;
  return typeof alternative?.transcript === "string" ? alternative.transcript : undefined;
}
export function infoText(info: RecordingInfo | undefined): string {
  if (!info) return "Recording: none; actually served model/version/UUID: unknown until a Results response.";
  return [
    `Latest recording requested: ${safeText(info.requestedModel)}; version ${safeText(info.requestedVersion)}`,
    `Actually served: ${[...info.servedModels].join("; ") || "unknown until a Results response"}`,
    `Metadata only: ${info.interim} interim, ${info.utteranceEnds} utterance-end, ${info.speechStarts} speech-start events; ${info.speakers.size} speakers; ${info.channels.size} channels; ${info.entities} entities; ${info.searchHits} search hits; ${info.extraKeys} extra keys. No metadata values retained.`,
  ].join("\n");
}
