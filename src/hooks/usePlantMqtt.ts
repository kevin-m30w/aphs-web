import { useCallback, useEffect, useRef, useState } from "react";
import {
	type BrokerConnectionState,
	type DeviceConnectionStatus,
	isValidMqttSerial,
	mqttService,
} from "../services/mqttService";

/** Subset of `PlantDetailData` fields that an IoT device can update over MQTT. */
export interface IncomingPlantMqttUpdates {
	humidity?: number;
	lastWatered?: string;
	status?: DeviceConnectionStatus;
}

export interface UsePlantMqttOptions {
	/** Paired MQTT device serial (e.g. "esp32-01", or "Not paired"). */
	mqttSerial: string;
	/** Whether the user has enabled live MQTT communication for this plant. */
	enabled: boolean;
	/** Invoked whenever valid IoT -> Web telemetry or health status arrives. */
	onPlantUpdate: (updates: IncomingPlantMqttUpdates) => void;
}

/**
 * React hook that binds a single plant's UI to `mqttService`.
 *
 * Responsibilities:
 * - Subscribes to IoT -> Web `telemetry` and `health` topics while `enabled`
 * - Stabilizes `onPlantUpdate` via a ref so parent re-renders never cause
 *   unsubscribe/resubscribe loops
 * - Exposes clean Web -> IoT action methods (`waterPlant`, `stopWatering`,
 *   `syncHumidityLimit`, `sendConnectionHealth`)
 */
export function usePlantMqtt({
	mqttSerial,
	enabled,
	onPlantUpdate,
}: UsePlantMqttOptions) {
	const [brokerState, setBrokerState] = useState<BrokerConnectionState>(() =>
		mqttService.getBrokerState(),
	);

	// Keep latest callback in a ref to avoid re-subscribing on every render
	const onPlantUpdateRef = useRef(onPlantUpdate);
	useEffect(() => {
		onPlantUpdateRef.current = onPlantUpdate;
	}, [onPlantUpdate]);

	// Track broker WebSocket connection status ("connecting" | "connected" | etc.)
	useEffect(() => {
		return mqttService.onBrokerStateChange(setBrokerState);
	}, []);

	// Subscribe to the paired IoT device when enabled and paired
	useEffect(() => {
		if (!enabled || !isValidMqttSerial(mqttSerial)) {
			return;
		}

		const unsubscribe = mqttService.subscribeToDevice(mqttSerial, {
			onTelemetry: (telemetry) => {
				const updates: IncomingPlantMqttUpdates = {
					// Receiving live sensor data confirms the device is online unless stated otherwise
					status: telemetry.connectionStatus ?? "Connected",
				};

				if (telemetry.humidity !== undefined) {
					updates.humidity = telemetry.humidity;
				}
				if (telemetry.lastWatered !== undefined) {
					updates.lastWatered = telemetry.lastWatered;
				}

				onPlantUpdateRef.current(updates);
			},
			onHealthStatus: (health) => {
				const updates: IncomingPlantMqttUpdates = {
					status: health.connectionStatus,
				};

				if (health.humidity !== undefined) {
					updates.humidity = health.humidity;
				}
				if (health.lastWatered !== undefined) {
					updates.lastWatered = health.lastWatered;
				}

				onPlantUpdateRef.current(updates);
			},
		});

		return unsubscribe;
	}, [enabled, mqttSerial]);

	/** [Web -> IoT] Sends the "WATER" signal + target humidity limit to the device. */
	const waterPlant = useCallback(
		(humidityLimit: number) => {
			return mqttService.sendWateringSignal(mqttSerial, humidityLimit, "WATER");
		},
		[mqttSerial],
	);

	/** [Web -> IoT] Sends the "STOP" signal to halt active watering. */
	const stopWatering = useCallback(
		(humidityLimit: number) => {
			return mqttService.sendWateringSignal(mqttSerial, humidityLimit, "STOP");
		},
		[mqttSerial],
	);

	/** [Web -> IoT] Pushes a newly saved target humidity limit to the device. */
	const syncHumidityLimit = useCallback(
		(humidityLimit: number) => {
			return mqttService.sendHumidityLimit(mqttSerial, humidityLimit);
		},
		[mqttSerial],
	);

	/** [Web -> IoT] Publishes an explicit connection status / healthcheck event. */
	const sendConnectionHealth = useCallback(
		(status: "PING" | DeviceConnectionStatus) => {
			return mqttService.sendHealthcheck(mqttSerial, status);
		},
		[mqttSerial],
	);

	return {
		brokerState,
		isBrokerConnecting: enabled && brokerState === "connecting",
		waterPlant,
		stopWatering,
		syncHumidityLimit,
		sendConnectionHealth,
	};
}
