import type React from "react";
import { useState } from "react";
import {
	DetailNavBar,
	DeviceStatus,
	HumidityLimitModal,
	MoistureDisplay,
	MQTTEditModal,
	PlantActions,
	PlantImageBox,
	PlantMetaCards,
	PlantNameEditor,
} from "../components/plant-details";
import { usePlantMqtt } from "../hooks/usePlantMqtt";
import {
	isValidMqttSerial,
	UNPAIRED_MQTT_SERIAL,
} from "../services/mqttService";

export interface PlantDetailData {
	id: string;
	name: string;
	status: "Connected" | "Disconnected";
	humidity: number;
	humidityLimit: number;
	/** Paired IoT device MQTT serial (or `"Not paired"` when unpaired). */
	MQTT: string;
	schedule?: string;
	imageUrl?: string;
	/** ISO 8601 timestamp string from IoT telemetry (or `"Never"` initially). */
	lastWatered?: string;
}

export interface PlantDetailsPageProps {
	plant: PlantDetailData;
	onBack: () => void;
	onUpdatePlant: (updated: Partial<PlantDetailData>) => void;
}

export const PlantDetailsPage: React.FC<PlantDetailsPageProps> = ({
	plant,
	onBack,
	onUpdatePlant,
}) => {
	const [showLimitModal, setShowLimitModal] = useState(false);
	const [showMQTTModal, setShowMQTTModal] = useState(false);

	const isPaired = isValidMqttSerial(plant.MQTT);
	const isConnected = isPaired && plant.status === "Connected";
	const humidityLimit = plant.humidityLimit || 80;

	// Bind live IoT <-> Web MQTT telemetry, healthchecks, and control actions
	const {
		isBrokerConnecting,
		waterPlant,
		syncHumidityLimit,
		sendConnectionHealth,
	} = usePlantMqtt({
		mqttSerial: plant.MQTT,
		enabled: isConnected,
		onPlantUpdate: (incomingUpdates) => {
			onUpdatePlant(incomingUpdates);
		},
	});

	const handleSaveName = (newName: string) => {
		onUpdatePlant({ name: newName });
	};

	/**
	 * [Web -> IoT] Sends the watering command + target humidity limit over MQTT.
	 * Live `humidity` and `lastWatered` updates arrive back from the IoT device.
	 */
	const handleWater = () => {
		if (!isConnected) return;
		waterPlant(humidityLimit);
	};

	/**
	 * Toggles the device connection state and notifies the IoT controller
	 * over the healthcheck topic.
	 */
	const handleToggleConnection = () => {
		if (!isPaired) {
			setShowMQTTModal(true);
			return;
		}

		if (isConnected) {
			sendConnectionHealth("Disconnected");
			onUpdatePlant({ status: "Disconnected" });
		} else {
			onUpdatePlant({ status: "Connected" });
			sendConnectionHealth("Connected");
		}
	};

	/**
	 * Saves the new target humidity limit to Supabase and pushes it to the
	 * paired IoT device over MQTT so automated thresholds stay in sync.
	 */
	const handleSaveLimit = (newLimit: number) => {
		onUpdatePlant({ humidityLimit: newLimit });
		if (isConnected) {
			syncHumidityLimit(newLimit);
		}
		setShowLimitModal(false);
	};

	/**
	 * Pairs or unpairs an MQTT device serial. Pairing a valid serial
	 * automatically enables the connection so telemetry starts streaming.
	 */
	const handleSaveMQTT = (newSerial: string) => {
		const trimmedSerial = newSerial.trim();
		if (isValidMqttSerial(trimmedSerial)) {
			onUpdatePlant({
				MQTT: trimmedSerial,
				status: "Connected",
			});
		} else {
			if (isConnected) {
				sendConnectionHealth("Disconnected");
			}
			onUpdatePlant({
				MQTT: UNPAIRED_MQTT_SERIAL,
				status: "Disconnected",
			});
		}
		setShowMQTTModal(false);
	};

	return (
		<div className="w-full max-w-5xl mx-auto pb-14 animate-in fade-in duration-200">
			{/* Master Window Card with Warm Subtle Gradient */}
			<div className="bg-gradient-to-br from-[#FFF3D9] via-[#FFE8BC] to-[#FFDE99] border-2 border-[#F7A503] rounded-2xl p-4 sm:p-6 md:p-8 shadow-sm flex flex-col gap-5 sm:gap-7 relative overflow-hidden">
				{/* 1. Bar: Integrated Top Navigation & Status Bar */}
				<DetailNavBar onBack={onBack} />

				{/* 2. Information Section: Photo Box (Left) + Plant Profile & Device (Right) */}
				<div className="flex flex-col md:flex-row items-center md:items-start gap-6 md:gap-8">
					{/* Photo Box */}
					<PlantImageBox />

					{/* Plant Profile, Meta & Device */}
					<div className="flex-1 w-full flex flex-col justify-between gap-3.5">
						{/* Plant Name Title Header & ID */}
						<div>
							<PlantNameEditor name={plant.name} onSaveName={handleSaveName} />
							<p className="text-xs sm:text-sm font-semibold text-amber-950/70 mt-0.5">
								ID:{" "}
								<span className="font-mono text-amber-950/90 font-bold">
									{plant.id}
								</span>
							</p>
						</div>

						{/* 3 Quick Overview Metadata Cards */}
						<PlantMetaCards
							lastWatered={plant.lastWatered}
							schedule={plant.schedule}
							humidityLimit={humidityLimit}
						/>

						{/* Device & Hardware Telemetry Widget */}
						<div className="w-full pt-3 border-t border-[#F7A503]/25">
							<DeviceStatus
								status={isConnected ? "Connected" : "Disconnected"}
								MQTT={plant.MQTT}
								isConnecting={isBrokerConnecting}
								onToggleConnection={handleToggleConnection}
								onEditMQTT={() => setShowMQTTModal(true)}
							/>
						</div>
					</div>
				</div>

				{/* Divider */}
				<div className="w-full border-t border-[#F7A503]/30" />

				{/* 3. Controls & 4. Buttons Section */}
				<div className="w-full flex flex-col gap-4">
					<div className="flex items-center justify-between">
						<h3 className="text-base sm:text-lg md:text-xl font-bold text-[#556925]">
							Moisture Telemetry & Actions
						</h3>
					</div>

					{/* Controls: Moisture Meter */}
					<div className="bg-[#FFF8E7]/95 border-2 border-[#FFDABC] rounded-xl px-4 sm:px-6 py-4 sm:py-5 shadow-inner">
						<MoistureDisplay
							humidity={plant.humidity}
							humidityLimit={humidityLimit}
						/>
					</div>

					{/* Buttons: Actions */}
					<div className="pt-1">
						<PlantActions
							onWater={handleWater}
							onOpenLimitModal={() => setShowLimitModal(true)}
							humidityLimit={humidityLimit}
							isConnected={isConnected}
						/>
					</div>
				</div>
			</div>

			{/* Target Humidity Limit Modal */}
			<HumidityLimitModal
				currentLimit={humidityLimit}
				isOpen={showLimitModal}
				onClose={() => setShowLimitModal(false)}
				onSave={handleSaveLimit}
			/>

			{/* MQTT Device Serial Pairing Modal */}
			<MQTTEditModal
				currentMQTT={plant.MQTT}
				isOpen={showMQTTModal}
				onClose={() => setShowMQTTModal(false)}
				onSave={handleSaveMQTT}
			/>
		</div>
	);
};
