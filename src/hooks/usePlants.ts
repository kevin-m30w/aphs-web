import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PlantDetailData } from "../pages";
import { isValidMqttSerial, mqttService } from "../services/mqttService";
import { type NewPlant, plantService } from "../services/plantService";

export function usePlants(userId: string | null | undefined) {
	const [plants, setPlants] = useState<PlantDetailData[]>([]);
	const [selectedPlantId, setSelectedPlantId] = useState<string | null>(null);

	// Keep a live reference to `plants` so callbacks can diff incoming MQTT updates
	// without re-creating functions or issuing redundant Supabase writes.
	const plantsRef = useRef<PlantDetailData[]>(plants);
	useEffect(() => {
		plantsRef.current = plants;
	}, [plants]);

	// Fetch the user's plants on sign-in
	useEffect(() => {
		if (!userId) {
			setPlants([]);
			setSelectedPlantId(null);
			return;
		}

		let isMounted = true;

		plantService
			.getPlants(userId)
			.then((userPlants) => {
				if (!isMounted) return;
				setPlants(userPlants);
			})
			.catch((error) => {
				console.error("Failed to load plants:", error);
			});

		return () => {
			isMounted = false;
		};
	}, [userId]);

	/**
	 * Updates local plant state and syncs only changed fields to Supabase.
	 * Skipping unchanged diffs prevents high-frequency MQTT sensor readings
	 * from spamming identical database UPDATE queries.
	 */
	const updatePlant = useCallback(
		async (plantId: string, updatedFields: Partial<PlantDetailData>) => {
			const existing = plantsRef.current.find((plant) => plant.id === plantId);
			if (existing) {
				const diff: Partial<PlantDetailData> = {};
				for (const key of Object.keys(updatedFields) as Array<
					keyof PlantDetailData
				>) {
					const nextValue = updatedFields[key];
					if (nextValue !== undefined && existing[key] !== nextValue) {
						(diff as Record<string, unknown>)[key] = nextValue;
					}
				}

				if (Object.keys(diff).length === 0) {
					return;
				}
				updatedFields = diff;
			}

			setPlants((prev) =>
				prev.map((plant) =>
					plant.id === plantId ? { ...plant, ...updatedFields } : plant,
				),
			);

			try {
				await plantService.updatePlant(plantId, updatedFields);
			} catch (error) {
				console.error("Failed to sync plant update to Supabase:", error);
			}
		},
		[],
	);

	// Keep background MQTT subscriptions active for all paired & connected plants
	// so Dashboard cards also reflect live IoT humidity, lastWatered, and status.
	const subscriptionKey = useMemo(
		() =>
			plants
				.filter((p) => p.status === "Connected" && isValidMqttSerial(p.MQTT))
				.map((p) => `${p.id}:${p.MQTT}`)
				.join("|"),
		[plants],
	);

	useEffect(() => {
		if (!subscriptionKey) return;

		const activePairs = subscriptionKey.split("|").map((entry) => {
			const separatorIndex = entry.indexOf(":");
			return {
				plantId: entry.slice(0, separatorIndex),
				mqttSerial: entry.slice(separatorIndex + 1),
			};
		});

		const cleanups = activePairs.map(({ plantId, mqttSerial }) =>
			mqttService.subscribeToDevice(mqttSerial, {
				onTelemetry: (telemetry) => {
					void updatePlant(plantId, {
						status: telemetry.connectionStatus ?? "Connected",
						...(telemetry.humidity !== undefined && {
							humidity: telemetry.humidity,
						}),
						...(telemetry.lastWatered !== undefined && {
							lastWatered: telemetry.lastWatered,
						}),
					});
				},
				onHealthStatus: (health) => {
					void updatePlant(plantId, {
						status: health.connectionStatus,
						...(health.humidity !== undefined && {
							humidity: health.humidity,
						}),
						...(health.lastWatered !== undefined && {
							lastWatered: health.lastWatered,
						}),
					});
				},
			}),
		);

		return () => {
			for (const cleanup of cleanups) {
				cleanup();
			}
		};
	}, [subscriptionKey, updatePlant]);

	/**
	 * Quick-water handler from Dashboard cards:
	 * Sends a real MQTT "WATER" command when the plant has a paired, connected device.
	 */
	const quickWater = useCallback((plantId: string) => {
		const targetPlant = plantsRef.current.find((plant) => plant.id === plantId);
		if (!targetPlant) return;

		if (
			targetPlant.status === "Connected" &&
			isValidMqttSerial(targetPlant.MQTT)
		) {
			mqttService.sendWateringSignal(
				targetPlant.MQTT,
				targetPlant.humidityLimit || 80,
				"WATER",
			);
		}
	}, []);

	const addPlant = useCallback(
		async (plantName: string) => {
			if (!userId) return;

			const newPlant: NewPlant = {
				name: plantName,
				status: "Disconnected",
				humidity: 0,
				humidityLimit: 80,
				lastWatered: "Never",
			};

			try {
				const savedPlant = await plantService.addPlant(newPlant, userId);
				setPlants((prev) => [savedPlant, ...prev]);
			} catch (error) {
				console.error("Failed to save new plant to Supabase:", error);
				throw error;
			}
		},
		[userId],
	);

	const selectedPlant = useMemo(
		() => plants.find((plant) => plant.id === selectedPlantId) ?? null,
		[plants, selectedPlantId],
	);

	return {
		plants,
		selectedPlantId,
		selectedPlant,
		setSelectedPlantId,
		updatePlant,
		quickWater,
		addPlant,
	};
}
