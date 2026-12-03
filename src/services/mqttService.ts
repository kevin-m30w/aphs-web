/**
 * ============================================================================
 * APHS MQTT SERVICE MODULE (Web <-> IoT Communication Layer)
 * ============================================================================
 * Architecture Overview:
 *   1. Constants & Broker Configuration (WebSocket URL, timeouts, topic map)
 *   2. Data Contracts (Explicit Web -> IoT and IoT -> Web TypeScript types)
 *   3. Pure Parsing & Validation Helpers (Browser-safe UTF-8 decoding, ISO dates)
 *   4. MqttService Class (Connection lifecycle, ref-counted topics, pub/sub API)
 *
 * Parameter Summary:
 *   [Web -> IoT]
 *     - mqttSerial       : Unique device serial paired to the plant
 *     - humidityLimit    : Target soil moisture percentage (0 - 100)
 *     - wateringSignal   : "WATER" | "STOP" | "NONE"
 *     - connectionStatus : "PING" | "Connected" | "Disconnected" (healthcheck)
 *
 *   [IoT -> Web]
 *     - humidity         : Live soil moisture percentage (0 - 100)
 *     - lastWatered      : ISO 8601 timestamp string (e.g. "2026-12-03T10:15:00.000Z")
 *     - connectionStatus : "Connected" | "Disconnected" (healthcheck / LWT)
 *
 * Quick Terminal Commands for Testing (run from project root, replace esp32-01):
 *   # 1. Watch everything the Web App publishes to the IoT device:
 *   npx mqtt sub -h broker.hivemq.com -p 8884 -l wss -t "aphs/devices/esp32-01/#" -v
 *
 *   # 2. Simulate IoT -> Web telemetry (Humidity + Last Watered ISO string):
 *   npx mqtt pub -h broker.hivemq.com -p 8884 -l wss -t "aphs/devices/esp32-01/telemetry" -m "{\"humidity\":68,\"lastWatered\":\"2026-12-03T10:30:00.000Z\",\"connectionStatus\":\"Connected\"}"
 *
 *   # 3. Simulate IoT -> Web healthcheck / connection status change:
 *   npx mqtt pub -h broker.hivemq.com -p 8884 -l wss -t "aphs/devices/esp32-01/health" -m "{\"connectionStatus\":\"Connected\"}"
 * ============================================================================
 */

import mqtt, { type IClientOptions, type MqttClient } from "mqtt";

// ============================================================================
// 1. CONSTANTS & BROKER CONFIGURATION
// ============================================================================

/** Sentinel value shown in the UI when a plant has no IoT device paired yet. */
export const UNPAIRED_MQTT_SERIAL = "Not paired";

/** How often (ms) the web client sends a healthcheck ping while subscribed. */
export const HEALTHCHECK_INTERVAL_MS = 15_000;

/**
 * Web browsers cannot open raw TCP MQTT sockets (port 1883); they MUST connect
 * over WebSockets (`ws://` or `wss://`). Override via `VITE_MQTT_BROKER_URL` in `.env.local`.
 */
export const MQTT_CONFIG: { brokerUrl: string; options: IClientOptions } = {
	brokerUrl:
		import.meta.env.VITE_MQTT_BROKER_URL || "wss://broker.hivemq.com:8884/mqtt",
	options: {
		clean: true,
		connectTimeout: 5_000,
		reconnectPeriod: 3_000,
		clientId: `aphs_web_${Math.random().toString(16).slice(2, 10)}`,
		username: import.meta.env.VITE_MQTT_USERNAME || undefined,
		password: import.meta.env.VITE_MQTT_PASSWORD || undefined,
	},
};

/**
 * Topic routing table keyed by the paired `mqttSerial`.
 * Separating `control` / `telemetry` / `health` keeps firmware logic simple.
 */
export const MQTT_TOPICS = {
	/** Web -> IoT: Watering signal ("WATER" | "STOP") and humidityLimit updates */
	control: (mqttSerial: string) => `aphs/devices/${mqttSerial}/control`,

	/** Web -> IoT: ConnectionStatus / healthcheck pings from the browser */
	webHealth: (mqttSerial: string) => `aphs/devices/${mqttSerial}/health/web`,

	/** IoT -> Web: Sensor readings (humidity %, lastWatered ISO string) */
	telemetry: (mqttSerial: string) => `aphs/devices/${mqttSerial}/telemetry`,

	/** IoT -> Web: Device ConnectionStatus / healthcheck / Last Will & Testament */
	iotHealth: (mqttSerial: string) => `aphs/devices/${mqttSerial}/health`,
} as const;

// ============================================================================
// 2. DATA CONTRACTS (TYPESCRIPT INTERFACES)
// ============================================================================

export type DeviceConnectionStatus = "Connected" | "Disconnected";
export type WateringSignal = "WATER" | "STOP" | "NONE";
export type WebHealthSignal = "PING" | DeviceConnectionStatus;
export type BrokerConnectionState =
	| "disconnected"
	| "connecting"
	| "connected"
	| "error";

/**
 * [Web -> IoT] Published to `aphs/devices/{mqttSerial}/control`
 * Sent when watering is triggered OR when the target humidity limit is updated.
 */
export interface WebToIotControlPayload {
	mqttSerial: string;
	humidityLimit: number;
	wateringSignal: WateringSignal;
	sentAt: string; // ISO 8601 string
}

/**
 * [Web -> IoT] Published to `aphs/devices/{mqttSerial}/health/web`
 * Lets the IoT device verify that a web dashboard is actively monitoring it.
 */
export interface WebToIotHealthPayload {
	mqttSerial: string;
	connectionStatus: WebHealthSignal;
	sentAt: string; // ISO 8601 string
}

/**
 * [IoT -> Web] Received on `aphs/devices/{mqttSerial}/telemetry`
 * Carries live soil moisture, optional last-watered ISO timestamp, and status.
 */
export interface IotToWebTelemetryPayload {
	humidity?: number;
	lastWatered?: string; // Normalized to ISO 8601 string when valid
	connectionStatus?: DeviceConnectionStatus;
}

/**
 * [IoT -> Web] Received on `aphs/devices/{mqttSerial}/health`
 * Carries device heartbeat or Last Will & Testament ("Disconnected").
 */
export interface IotToWebHealthPayload {
	connectionStatus: DeviceConnectionStatus;
	humidity?: number;
	lastWatered?: string; // Normalized to ISO 8601 string when valid
}

export interface DeviceSubscriptionHandlers {
	onTelemetry?: (payload: IotToWebTelemetryPayload) => void;
	onHealthStatus?: (payload: IotToWebHealthPayload) => void;
}

// ============================================================================
// 3. PURE PARSING & VALIDATION HELPERS
// ============================================================================

const utf8Decoder = new TextDecoder("utf-8");

/**
 * Returns true if the plant has a real, non-empty MQTT serial paired to it.
 */
export function isValidMqttSerial(
	mqttSerial: string | null | undefined,
): mqttSerial is string {
	if (!mqttSerial) return false;
	const trimmed = mqttSerial.trim();
	return trimmed.length > 0 && trimmed !== UNPAIRED_MQTT_SERIAL;
}

/**
 * Safely decodes raw MQTT packet bytes into a UTF-8 string in the browser.
 * Note: In Vite/browser builds, MQTT.js passes a `Uint8Array` rather than Node's
 * `Buffer`. Calling `uint8Array.toString()` returns comma-separated byte numbers
 * ("123,34,...") instead of JSON text, so `TextDecoder` is required here.
 */
function decodePayloadBytes(rawPayload: Uint8Array): string {
	return utf8Decoder.decode(rawPayload).trim();
}

/** Clamps a numeric moisture reading into the valid 0–100% range. */
function clampHumidity(value: unknown): number | undefined {
	const numeric = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(numeric)) return undefined;
	return Math.min(100, Math.max(0, Math.round(numeric)));
}

/**
 * Validates an incoming timestamp and normalizes it to strict ISO 8601 format
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`), returning `undefined` if unparseable.
 */
function normalizeIsoTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	const parsedMs = new Date(value).getTime();
	if (Number.isNaN(parsedMs)) return undefined;
	return new Date(parsedMs).toISOString();
}

/**
 * Normalizes flexible IoT status strings (e.g. "online", "PONG", "Connected",
 * "offline", "Disconnected") into `"Connected" | "Disconnected"`.
 */
function normalizeConnectionStatus(
	value: unknown,
): DeviceConnectionStatus | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();

	if (
		normalized === "connected" ||
		normalized === "online" ||
		normalized === "pong" ||
		normalized === "ok" ||
		normalized === "watered" ||
		normalized === "watering"
	) {
		return "Connected";
	}

	if (
		normalized === "disconnected" ||
		normalized === "offline" ||
		normalized === "error"
	) {
		return "Disconnected";
	}

	return undefined;
}

/**
 * Parses an incoming IoT telemetry packet. Supports both structured JSON
 * (`{"humidity": 65, "lastWatered": "2026-12-03T10:00:00Z"}`) and plain numeric
 * payloads (`"65"`) for simple Arduino sketches.
 */
function parseTelemetryMessage(text: string): IotToWebTelemetryPayload | null {
	if (!text) return null;

	try {
		const record = JSON.parse(text) as Record<string, unknown>;
		if (typeof record === "number") {
			return { humidity: clampHumidity(record) };
		}

		const humidity = clampHumidity(record.humidity);
		const lastWatered = normalizeIsoTimestamp(record.lastWatered);
		const connectionStatus = normalizeConnectionStatus(
			record.connectionStatus ?? record.status,
		);

		if (
			humidity === undefined &&
			lastWatered === undefined &&
			connectionStatus === undefined
		) {
			return null;
		}

		return { humidity, lastWatered, connectionStatus };
	} catch {
		// Fallback if firmware sends a raw number string like "72"
		const rawHumidity = clampHumidity(text);
		return rawHumidity !== undefined ? { humidity: rawHumidity } : null;
	}
}

/**
 * Parses an incoming IoT healthcheck / connection status packet.
 * Supports JSON (`{"connectionStatus": "Connected"}`) or plain strings (`"Connected"`).
 */
function parseHealthMessage(text: string): IotToWebHealthPayload | null {
	if (!text) return null;

	try {
		const record = JSON.parse(text) as Record<string, unknown>;
		const connectionStatus = normalizeConnectionStatus(
			record.connectionStatus ?? record.status,
		);
		if (!connectionStatus) return null;

		return {
			connectionStatus,
			humidity: clampHumidity(record.humidity),
			lastWatered: normalizeIsoTimestamp(record.lastWatered),
		};
	} catch {
		const plainStatus = normalizeConnectionStatus(text);
		return plainStatus ? { connectionStatus: plainStatus } : null;
	}
}

// ============================================================================
// 4. STATEFUL MQTT CLIENT MANAGER
// ============================================================================

class MqttService {
	private client: MqttClient | null = null;
	private brokerState: BrokerConnectionState = "disconnected";
	private stateListeners = new Set<(state: BrokerConnectionState) => void>();

	/**
	 * Tracks how many active subscribers listen to each MQTT topic so unmounting
	 * one React component does not accidentally unsubscribe another component.
	 */
	private topicSubscriberCounts = new Map<string, number>();
	private deviceHeartbeatCounts = new Map<string, number>();
	private deviceHeartbeatTimers = new Map<string, number>();

	// --- Broker Connection Lifecycle ---

	/** Opens (or reuses) the shared WebSocket connection to the MQTT broker. */
	public connect(): MqttClient | null {
		if (this.client) {
			if (this.client.disconnected) {
				this.setBrokerState("connecting");
				this.client.reconnect();
			}
			return this.client;
		}

		this.setBrokerState("connecting");

		try {
			const client = mqtt.connect(MQTT_CONFIG.brokerUrl, MQTT_CONFIG.options);
			this.client = client;

			client.on("connect", () => {
				this.setBrokerState("connected");
			});

			client.on("reconnect", () => {
				this.setBrokerState("connecting");
			});

			client.on("close", () => {
				if (this.brokerState !== "error") {
					this.setBrokerState("disconnected");
				}
			});

			client.on("offline", () => {
				this.setBrokerState("disconnected");
			});

			client.on("error", (error) => {
				console.error("[MQTT] Broker connection error:", error);
				this.setBrokerState("error");
			});

			return client;
		} catch (error) {
			console.error("[MQTT] Failed to create MQTT client:", error);
			this.setBrokerState("error");
			return null;
		}
	}

	/** Cleanly closes the shared MQTT broker connection. */
	public disconnect(): void {
		if (!this.client) return;
		for (const timerId of this.deviceHeartbeatTimers.values()) {
			window.clearInterval(timerId);
		}
		this.deviceHeartbeatTimers.clear();
		this.deviceHeartbeatCounts.clear();
		this.client.end(true);
		this.client = null;
		this.topicSubscriberCounts.clear();
		this.setBrokerState("disconnected");
	}

	public getBrokerState(): BrokerConnectionState {
		return this.brokerState;
	}

	/** Subscribes to broker-level connection state changes ("connecting", "connected", etc.). */
	public onBrokerStateChange(
		listener: (state: BrokerConnectionState) => void,
	): () => void {
		this.stateListeners.add(listener);
		listener(this.brokerState);
		return () => {
			this.stateListeners.delete(listener);
		};
	}

	private setBrokerState(nextState: BrokerConnectionState): void {
		if (this.brokerState === nextState) return;
		this.brokerState = nextState;
		for (const listener of this.stateListeners) {
			listener(nextState);
		}
	}

	// --- Web -> IoT Publishers ---

	/**
	 * [Web -> IoT] Sends a watering signal ("WATER" or "STOP") along with the
	 * paired `mqttSerial` and target `humidityLimit`.
	 */
	public sendWateringSignal(
		mqttSerial: string,
		humidityLimit: number,
		wateringSignal: WateringSignal = "WATER",
	): boolean {
		if (!isValidMqttSerial(mqttSerial)) return false;

		const payload: WebToIotControlPayload = {
			mqttSerial: mqttSerial.trim(),
			humidityLimit: clampHumidity(humidityLimit) ?? 80,
			wateringSignal,
			sentAt: new Date().toISOString(),
		};

		return this.publishJson(MQTT_TOPICS.control(payload.mqttSerial), payload);
	}

	/**
	 * [Web -> IoT] Pushes an updated target `humidityLimit` to the IoT device
	 * without triggering immediate manual watering (`wateringSignal: "NONE"`).
	 */
	public sendHumidityLimit(mqttSerial: string, humidityLimit: number): boolean {
		return this.sendWateringSignal(mqttSerial, humidityLimit, "NONE");
	}

	/**
	 * [Web -> IoT] Publishes a connection status / healthcheck ping so the IoT
	 * device knows the web client is online (or disconnecting).
	 */
	public sendHealthcheck(
		mqttSerial: string,
		connectionStatus: WebHealthSignal = "PING",
	): boolean {
		if (!isValidMqttSerial(mqttSerial)) return false;

		const payload: WebToIotHealthPayload = {
			mqttSerial: mqttSerial.trim(),
			connectionStatus,
			sentAt: new Date().toISOString(),
		};

		return this.publishJson(MQTT_TOPICS.webHealth(payload.mqttSerial), payload);
	}

	private publishJson(topic: string, payload: unknown): boolean {
		const client = this.connect();
		if (!client) return false;

		client.publish(topic, JSON.stringify(payload), { qos: 1 }, (error) => {
			if (error) {
				console.error(`[MQTT] Failed to publish to "${topic}":`, error);
			}
		});
		return true;
	}

	// --- IoT -> Web Subscriptions ---

	/**
	 * [IoT -> Web] Subscribes to a paired device's `telemetry` and `health` topics,
	 * starts a periodic Web -> IoT healthcheck ping, and returns a cleanup function.
	 */
	public subscribeToDevice(
		mqttSerial: string,
		handlers: DeviceSubscriptionHandlers,
	): () => void {
		if (!isValidMqttSerial(mqttSerial)) {
			return () => {};
		}

		const client = this.connect();
		if (!client) {
			return () => {};
		}

		const cleanSerial = mqttSerial.trim();
		const telemetryTopic = MQTT_TOPICS.telemetry(cleanSerial);
		const iotHealthTopic = MQTT_TOPICS.iotHealth(cleanSerial);

		this.retainTopic(client, telemetryTopic);
		this.retainTopic(client, iotHealthTopic);
		this.retainHeartbeat(cleanSerial);

		const handleIncomingMessage = (topic: string, rawPayload: Uint8Array) => {
			if (topic !== telemetryTopic && topic !== iotHealthTopic) return;

			const text = decodePayloadBytes(rawPayload);

			if (topic === telemetryTopic && handlers.onTelemetry) {
				const parsed = parseTelemetryMessage(text);
				if (parsed) handlers.onTelemetry(parsed);
			} else if (topic === iotHealthTopic && handlers.onHealthStatus) {
				const parsed = parseHealthMessage(text);
				if (parsed) handlers.onHealthStatus(parsed);
			}
		};

		client.on("message", handleIncomingMessage);

		return () => {
			this.releaseHeartbeat(cleanSerial);
			client.removeListener("message", handleIncomingMessage);
			this.releaseTopic(client, telemetryTopic);
			this.releaseTopic(client, iotHealthTopic);
		};
	}

	private retainHeartbeat(mqttSerial: string): void {
		const count = this.deviceHeartbeatCounts.get(mqttSerial) ?? 0;
		this.deviceHeartbeatCounts.set(mqttSerial, count + 1);

		if (count === 0) {
			this.sendHealthcheck(mqttSerial, "PING");
			const timerId = window.setInterval(() => {
				if (this.brokerState === "connected") {
					this.sendHealthcheck(mqttSerial, "PING");
				}
			}, HEALTHCHECK_INTERVAL_MS);
			this.deviceHeartbeatTimers.set(mqttSerial, timerId);
		}
	}

	private releaseHeartbeat(mqttSerial: string): void {
		const count = this.deviceHeartbeatCounts.get(mqttSerial) ?? 0;
		if (count <= 1) {
			this.deviceHeartbeatCounts.delete(mqttSerial);
			const timerId = this.deviceHeartbeatTimers.get(mqttSerial);
			if (timerId !== undefined) {
				window.clearInterval(timerId);
				this.deviceHeartbeatTimers.delete(mqttSerial);
			}
		} else {
			this.deviceHeartbeatCounts.set(mqttSerial, count - 1);
		}
	}

	private retainTopic(client: MqttClient, topic: string): void {
		const currentCount = this.topicSubscriberCounts.get(topic) ?? 0;
		this.topicSubscriberCounts.set(topic, currentCount + 1);

		if (currentCount === 0) {
			client.subscribe(topic, { qos: 1 }, (error) => {
				if (error) {
					console.error(`[MQTT] Failed to subscribe to "${topic}":`, error);
				}
			});
		}
	}

	private releaseTopic(client: MqttClient, topic: string): void {
		const currentCount = this.topicSubscriberCounts.get(topic) ?? 0;
		if (currentCount <= 1) {
			this.topicSubscriberCounts.delete(topic);
			if (client.connected) {
				client.unsubscribe(topic);
			}
		} else {
			this.topicSubscriberCounts.set(topic, currentCount - 1);
		}
	}
}

export const mqttService = new MqttService();
