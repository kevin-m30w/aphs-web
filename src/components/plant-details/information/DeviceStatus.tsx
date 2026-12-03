import { Pencil, RefreshCw, Wifi, WifiOff } from "lucide-react";
import type React from "react";
import {
	isValidMqttSerial,
	UNPAIRED_MQTT_SERIAL,
} from "../../../services/mqttService";

export interface DeviceStatusProps {
	status: "Connected" | "Disconnected";
	MQTT: string;
	isConnecting?: boolean;
	onToggleConnection: () => void;
	onEditMQTT: () => void;
}

/**
 * Displays the paired MQTT device serial, live connection state,
 * and controls for pairing/connecting to the IoT controller.
 */
export const DeviceStatus: React.FC<DeviceStatusProps> = ({
	status,
	MQTT,
	isConnecting = false,
	onToggleConnection,
	onEditMQTT,
}) => {
	const isPaired = isValidMqttSerial(MQTT);
	const isConnected = isPaired && status === "Connected";

	const handleActionClick = () => {
		// If no MQTT serial is paired yet, open the serial editor first
		if (!isPaired) {
			onEditMQTT();
			return;
		}
		onToggleConnection();
	};

	return (
		<div className="w-full flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap">
			{/* Device Info (Left) */}
			<div className="flex flex-col gap-1 text-left">
				<div className="flex items-center gap-2">
					<span
						className={`w-2.5 h-2.5 rounded-full ${
							isConnected ? "bg-[#768C3A] animate-pulse" : "bg-rose-500"
						}`}
					/>
					<span
						className={`text-base sm:text-lg font-black tracking-tight flex items-center gap-1.5 ${
							isConnected ? "text-[#556925]" : "text-rose-600"
						}`}
					>
						{isConnected ? (
							<>
								<Wifi className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
								Device Connected
							</>
						) : (
							<>
								<WifiOff className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
								Device Offline
							</>
						)}
					</span>
				</div>

				<div className="flex items-center gap-2 text-xs font-semibold text-amber-950/70">
					<span>
						MQTT Serial:{" "}
						<span className="font-mono font-bold text-[#556925] bg-white/70 px-1.5 py-0.5 rounded-md border border-[#FFDABC]">
							{isPaired ? MQTT : UNPAIRED_MQTT_SERIAL}
						</span>
					</span>
					<button
						type="button"
						onClick={onEditMQTT}
						aria-label="Edit MQTT serial"
						className="p-1 text-[#556925] hover:text-[#F7A503] cursor-pointer"
					>
						<Pencil className="w-3.5 h-3.5" />
					</button>
				</div>
			</div>

			{/* Connect / Pair / Disconnect Button (Right) */}
			<button
				type="button"
				onClick={handleActionClick}
				disabled={isConnecting}
				className={`text-xs sm:text-sm font-black px-4 py-2 rounded-xl border-2 transition-all duration-200 cursor-pointer active:scale-95 flex items-center gap-1.5 shadow-xs shrink-0 ${
					isConnected
						? "bg-white hover:bg-rose-50 text-[#556925] hover:text-rose-700 border-[#768C3A]/60 hover:border-rose-300"
						: "bg-[#768C3A] hover:bg-[#556925] text-white border-[#556925]"
				}`}
			>
				<RefreshCw
					className={`w-3.5 h-3.5 ${isConnecting ? "animate-spin" : ""}`}
				/>
				<span>
					{!isPaired
						? "Pair Device"
						: isConnecting
							? "Connecting..."
							: isConnected
								? "Disconnect"
								: "Connect"}
				</span>
			</button>
		</div>
	);
};
