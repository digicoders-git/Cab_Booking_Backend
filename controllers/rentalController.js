const RentalPackage = require("../models/RentalPackage");
const RentalBooking = require("../models/RentalBooking");
const AppSetting = require("../models/AppSetting");
const { sendPushNotification } = require("../utils/fcmNotification");
const { generateId } = require("../utils/globalUniqueness"); // Assume custom ID generator exists or use simple random

// Generate unique booking ID fallback
const generateBookingId = () => {
    return 'RENTAL-' + Date.now() + Math.floor(Math.random() * 1000);
};

// --- ADMIN APIs ---

exports.createRentalPackage = async (req, res) => {
    try {
        const package = await RentalPackage.create(req.body);
        res.status(201).json({ success: true, message: "Package created", package });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.updateRentalPackage = async (req, res) => {
    try {
        const { id } = req.params;
        const package = await RentalPackage.findByIdAndUpdate(id, req.body, { new: true });
        if (!package) return res.status(404).json({ success: false, message: "Package not found" });
        
        res.json({ success: true, message: "Package updated successfully", package });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getRentalPackagesAdmin = async (req, res) => {
    try {
        const packages = await RentalPackage.find().populate("carCategory", "name");
        res.json({ success: true, packages });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getAllRentalBookingsAdmin = async (req, res) => {
    try {
        const bookings = await RentalBooking.find()
            .populate("user", "name phone email image")
            .populate("carCategory", "name image")
            .populate("rentalPackage")
            .populate("driver", "name phone carDetails vehicleNumber email")
            .sort({ createdAt: -1 });
        res.json({ success: true, bookings });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.deleteRentalBookingAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        const booking = await RentalBooking.findByIdAndDelete(id);
        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
        
        res.json({ success: true, message: "Rental booking deleted successfully" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.toggleRentalPackageStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const package = await RentalPackage.findById(id);
        if (!package) return res.status(404).json({ success: false, message: "Package not found" });
        
        package.isActive = !package.isActive;
        await package.save();
        res.json({ success: true, message: "Status updated", package });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.deleteRentalPackage = async (req, res) => {
    try {
        const { id } = req.params;
        const package = await RentalPackage.findByIdAndDelete(id);
        if (!package) return res.status(404).json({ success: false, message: "Package not found" });
        
        res.json({ success: true, message: "Package deleted successfully" });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// --- USER APIs ---

exports.getActiveRentalPackages = async (req, res) => {
    try {
        const packages = await RentalPackage.find({ isActive: true }).populate("carCategory", "name image");
        res.json({ success: true, packages });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Calculate Distance in KM (Haversine Formula)
const getDistanceFromLatLonInKm = (lat1, lon1, lat2, lon2) => {
    if (lat1 === undefined || lon1 === undefined || lat2 === undefined || lon2 === undefined || lat1 === null || lon1 === null || lat2 === null || lon2 === null) return 9999;
    const R = 6371; // Earth's radius in km
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
};

// Start Rental Waterfall Dispatch (One-by-one to nearest drivers)
const startRentalWaterfallMatching = async (bookingId) => {
    try {
        const booking = await RentalBooking.findById(bookingId).populate("rentalPackage");
        if (!booking || booking.status !== "Pending") return;

        const AppSetting = require("../models/AppSetting");
        const Driver = require("../models/Driver");
        const { getIO } = require("../socket/socket");
        const { sendPushNotification } = require("../utils/fcmNotification");

        const appSettings = await AppSetting.findOne() || {};
        const popupSeconds = appSettings.driverRentalPopupTimerSeconds || 15;
        const timeoutMinutes = appSettings.rentalRequestTimeoutMinutes || 5;
        const maxRadiusKm = appSettings.driverRentalMaxSearchRadiusKm || 25;
        const maxDurationMs = timeoutMinutes * 60 * 1000;
        const startTime = Date.now();

        // 1. Find all online and free drivers with matching carCategory
        // Driver must be online, available, and NOT on any active ride (Rental/Private/Shared)
        let eligibleDrivers = await Driver.find({
            "carDetails.carType": booking.carCategory,
            isOnline: true,
            isAvailable: true,
            $or: [
                { currentRideType: null },
                { currentRideType: "null" },
                { currentRideType: "" }
            ]
        });

        // Double check: Exclude any driver who currently has an active Rental booking in progress
        const busyRentalDrivers = await RentalBooking.find({
            status: { $in: ["Accepted", "Arrived", "Started"] },
            driver: { $ne: null }
        }).distinct("driver");

        if (busyRentalDrivers.length > 0) {
            eligibleDrivers = eligibleDrivers.filter(
                d => !busyRentalDrivers.some(busyId => busyId.toString() === d._id.toString())
            );
        }

        if (!eligibleDrivers || eligibleDrivers.length === 0) {
            console.log(`⚠️ [Rental Waterfall] No online drivers available for car category: ${booking.carCategory}`);
            setTimeout(async () => {
                const b = await RentalBooking.findById(bookingId);
                if (b && b.status === "Pending") {
                    b.status = "Expired";
                    b.cancelReason = "No online drivers available near pickup location";
                    await b.save();
                    try {
                        const io = getIO();
                        io.emit("rental_request_cancelled", { bookingId: b._id });
                        if (b.user) {
                            io.to(b.user.toString()).emit("booking_update", {
                                bookingId: b._id,
                                status: "Expired",
                                message: "No drivers available near your location. Rental request expired."
                            });
                        }
                    } catch (_) {}
                }
            }, timeoutMinutes * 60 * 1000);
            return;
        }

        // 2. Sort drivers by distance from pickup location (Nearest first)
        const pLat = booking.pickupLocation?.lat;
        const pLng = booking.pickupLocation?.lng;

        const allCandidates = eligibleDrivers.map(d => {
            const dLat = d.currentLocation?.latitude;
            const dLng = d.currentLocation?.longitude;
            const dist = getDistanceFromLatLonInKm(pLat, pLng, dLat, dLng);
            return { driver: d, dist };
        }).sort((a, b) => a.dist - b.dist);

        // Filter drivers within configured max radius (KM)
        let sortedCandidates = allCandidates.filter(c => c.dist <= maxRadiusKm);

        // Fallback: If no GPS location exists for test drivers (dist === 9999), include them so test rides work
        if (sortedCandidates.length === 0 && allCandidates.some(c => c.dist === 9999)) {
            sortedCandidates = allCandidates;
        }

        console.log(`🎯 [Rental Waterfall] Booking ${booking.bookingId}: Found ${sortedCandidates.length} eligible drivers within ${maxRadiusKm}km. (Nearest: ${sortedCandidates[0]?.dist < 9999 ? sortedCandidates[0]?.dist.toFixed(2) + ' km' : 'No GPS'})`);

        if (sortedCandidates.length === 0) {
            console.log(`⚠️ [Rental Waterfall] No drivers found within ${maxRadiusKm} km radius for booking ${booking.bookingId}`);
            setTimeout(async () => {
                const b = await RentalBooking.findById(bookingId);
                if (b && b.status === "Pending") {
                    b.status = "Expired";
                    b.cancelReason = `No drivers found within ${maxRadiusKm} km radius`;
                    await b.save();
                    try {
                        const io = getIO();
                        io.emit("rental_request_cancelled", { bookingId: b._id });
                        if (b.user) {
                            io.to(b.user.toString()).emit("booking_update", {
                                bookingId: b._id,
                                status: "Expired",
                                message: `No drivers available within ${maxRadiusKm} km of your pickup location. Rental request expired.`
                            });
                        }
                    } catch (_) {}
                }
            }, timeoutMinutes * 60 * 1000);
            return;
        }

        let currentIndex = 0;
        let lastDriverId = null;

        const attemptNextDriver = async () => {
            try {
                // Check fresh booking status
                const currentBooking = await RentalBooking.findById(bookingId);
                if (!currentBooking) return;

                if (currentBooking.status !== "Pending") {
                    console.log(`🛑 [Rental Waterfall] Booking ${bookingId} is now ${currentBooking.status}. Stopping waterfall.`);
                    return;
                }

                // Check if total booking timeout reached
                if (Date.now() - startTime >= maxDurationMs) {
                    console.log(`⏰ [Rental Waterfall] Booking ${bookingId} expired after ${timeoutMinutes} minutes.`);
                    currentBooking.status = "Expired";
                    currentBooking.cancelReason = "Request timed out. No driver accepted in time";
                    await currentBooking.save();

                    const io = getIO();
                    io.emit("rental_request_cancelled", { bookingId: currentBooking._id });
                    if (currentBooking.user) {
                        io.to(currentBooking.user.toString()).emit("booking_update", {
                            bookingId: currentBooking._id,
                            status: "Expired",
                            message: "Rental request expired as no drivers accepted in time. Please try again."
                        });
                    }
                    return;
                }

                const io = getIO();

                // If previous driver didn't accept in time, close their popup
                if (lastDriverId) {
                    io.to(lastDriverId.toString()).emit("rental_request_timeout", {
                        bookingId: currentBooking._id
                    });
                }

                // Stop when all candidates have been tried once — DO NOT repeat to the same drivers
                if (currentIndex >= sortedCandidates.length) {
                    console.log(`🏁 [Rental Waterfall] All ${sortedCandidates.length} eligible drivers have been requested once. No repeats. Ending waterfall.`);
                    currentBooking.status = "Expired";
                    currentBooking.cancelReason = "All nearby drivers missed or declined the request";
                    await currentBooking.save();

                    const io = getIO();
                    io.emit("rental_request_cancelled", { bookingId: currentBooking._id });
                    if (currentBooking.user) {
                        io.to(currentBooking.user.toString()).emit("booking_update", {
                            bookingId: currentBooking._id,
                            status: "Expired",
                            message: "Nearby drivers were busy or did not accept. Rental request expired. Please try again."
                        });
                    }
                    return;
                }

                const candidate = sortedCandidates[currentIndex].driver;
                const candidateDist = sortedCandidates[currentIndex].dist;
                currentIndex++;
                lastDriverId = candidate._id;

                console.log(`📢 [Rental Waterfall] Dispatching to Driver #${currentIndex}: ${candidate.name} (${candidateDist < 9999 ? candidateDist.toFixed(1) + 'km' : 'No GPS'}) [Timer: ${popupSeconds}s]`);

                const pkg = booking.rentalPackage || {};
                const socketData = {
                    bookingId: currentBooking._id,
                    displayId: currentBooking.bookingId,
                    pickupLocation: currentBooking.pickupLocation,
                    package: pkg.name || "Hourly Rental",
                    hours: pkg.hours || 2,
                    distance: pkg.baseDistance || 20,
                    fare: pkg.basePrice || 0,
                    extraKmRate: pkg.extraKmPrice || 12,
                    extraHourRate: pkg.extraMinutePrice || 2,
                    popupTimerSeconds: popupSeconds
                };

                // 1. Socket emission to this specific driver only
                io.to(candidate._id.toString()).emit("new_rental_request", socketData);

                // 2. FCM Push Notification (if token exists)
                if (candidate.fcmToken) {
                    sendPushNotification(candidate.fcmToken, {
                        title: "🚖 New Rental Ride Request!",
                        body: `${pkg.name || 'Rental'} - ₹${pkg.basePrice || ''}. Tap to accept (${popupSeconds}s).`,
                        data: {
                            type: "NEW_RENTAL_REQUEST",
                            bookingId: currentBooking._id.toString(),
                            displayId: (currentBooking.bookingId || '').toString(),
                            package: (pkg.name || "Hourly Rental").toString(),
                            hours: (pkg.hours || 2).toString(),
                            distance: (pkg.baseDistance || 20).toString(),
                            fare: (pkg.basePrice || 0).toString(),
                            extraKmRate: (pkg.extraKmPrice || 12).toString(),
                            extraHourRate: (pkg.extraMinutePrice || 2).toString(),
                            pickupAddress: (currentBooking.pickupLocation?.address || '').toString(),
                            popupTimerSeconds: popupSeconds.toString()
                        }
                    }).catch(err => console.error(`FCM error for driver ${candidate._id}:`, err.message));
                }

                // Schedule next driver attempt after popupSeconds
                setTimeout(attemptNextDriver, popupSeconds * 1000);

            } catch (innerErr) {
                console.error("[Rental Waterfall] Error in attemptNextDriver:", innerErr.message);
            }
        };

        // Trigger first driver attempt
        attemptNextDriver();

    } catch (err) {
        console.error("[Rental Waterfall] Error in startRentalWaterfallMatching:", err.message);
    }
};

exports.rejectRentalBooking = async (req, res) => {
    try {
        const { id } = req.params;
        const io = require("../socket/socket").getIO();
        io.to(req.user.id.toString()).emit("rental_request_timeout", { bookingId: id });
        res.json({ success: true, message: "Rental request declined" });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

exports.bookRental = async (req, res) => {
    try {
        const { packageId, pickupLocation, paymentMethod, userId } = req.body;
        const callerRole = (req.user?.role || "").toLowerCase();
        let targetUserId = null;

        if (callerRole === "user") {
            targetUserId = req.user.id;
        } else if (["admin", "superadmin", "subadmin"].includes(callerRole)) {
            const Admin = require("../models/Admin");
            const User = require("../models/User");
            const admin = await Admin.findById(req.user.id);
            if (!admin || (admin.isActive === false && admin.role !== "SuperAdmin")) {
                return res.status(403).json({ success: false, message: "Access Denied: Admin account inactive or not found" });
            }
            if (!userId) {
                return res.status(400).json({ success: false, message: "User ID is required when admin books a rental ride" });
            }
            const targetUser = await User.findById(userId);
            if (!targetUser) {
                return res.status(404).json({ success: false, message: "Target user not found" });
            }
            targetUserId = targetUser._id;
        } else {
            return res.status(403).json({ success: false, message: "Access denied" });
        }

        if (!packageId || !pickupLocation || !pickupLocation.address || pickupLocation.lat === undefined || pickupLocation.lng === undefined) {
            return res.status(400).json({ success: false, message: "Package ID and valid pickup location are required" });
        }

        const package = await RentalPackage.findById(packageId);
        if (!package) return res.status(404).json({ success: false, message: "Package not found" });
        if (package.isActive === false) return res.status(400).json({ success: false, message: "Selected rental package is inactive" });

        const validPaymentMethod = ["Cash", "Online"].includes(paymentMethod) ? paymentMethod : "Cash";
        const appSettings = await AppSetting.findOne() || {};
        const otp = Math.floor(1000 + Math.random() * 9000).toString();

        const booking = await RentalBooking.create({
            bookingId: generateBookingId(),
            otp,
            user: targetUserId,
            carCategory: package.carCategory,
            rentalPackage: package._id,
            pickupLocation,
            paymentMethod: validPaymentMethod,
            fareDetails: {
                baseFare: package.basePrice,
                totalFare: package.basePrice // Initial estimation
            }
        });

        res.status(201).json({ success: true, message: "Rental Booking created", booking });

        // Start Waterfall One-By-One Dispatch to Nearest Drivers
        startRentalWaterfallMatching(booking._id);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getUserRentalBookings = async (req, res) => {
    try {
        const bookings = await RentalBooking.find({ user: req.user.id })
            .populate("rentalPackage")
            .populate("carCategory", "name image")
            .populate("driver", "name phone image currentLocation currentHeading carDetails rating")
            .sort({ createdAt: -1 });
        res.json({ success: true, bookings });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.getRentalBookingDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const booking = await RentalBooking.findById(id)
            .populate("rentalPackage")
            .populate("carCategory", "name image")
            .populate("driver", "name phone image currentLocation currentHeading carDetails rating")
            .populate("user", "name phone");

        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        res.json({ success: true, booking });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.cancelRentalBooking = async (req, res) => {
    try {
        const { id } = req.params;
        const booking = await RentalBooking.findById(id);

        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        // Check ownership
        if (booking.user.toString() !== req.user.id.toString()) {
            return res.status(403).json({ success: false, message: "Unauthorized to cancel this booking" });
        }

        if (booking.status !== "Pending" && booking.status !== "Accepted") {
            return res.status(400).json({ success: false, message: "Cannot cancel a booking that is already in progress or completed" });
        }

        booking.status = "Cancelled";
        await booking.save();

        if (booking.driver) {
            const Driver = require("../models/Driver");
            const driver = await Driver.findByIdAndUpdate(booking.driver, {
                isAvailable: true,
                currentRideType: null
            });
            
            if (driver) {
                // Notify driver via Socket
                try {
                    const io = require("../socket/socket").getIO();
                    io.to(driver._id.toString()).emit("rental_cancelled_by_user", { bookingId: booking._id });
                } catch (socketErr) {
                    console.error("Socket error on cancel rental:", socketErr);
                }

                // Notify driver via FCM
                if (driver.fcmToken) {
                    const { sendPushNotification } = require("../utils/fcmNotification");
                    sendPushNotification(driver.fcmToken, {
                        title: "Rental Ride Cancelled",
                        body: "The customer has cancelled the rental ride.",
                        data: { type: "RENTAL_CANCELLED", bookingId: booking._id.toString() }
                    });
                }
            }
        } else {
            // If no driver was assigned yet, broadcast cancellation so drivers remove the popup
            try {
                const io = require("../socket/socket").getIO();
                io.emit("rental_request_cancelled", { bookingId: booking._id });
            } catch (socketErr) {
                console.error("Socket error on cancel rental broadcast:", socketErr);
            }
        }

        res.json({ success: true, message: "Booking cancelled successfully", booking });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// --- DRIVER APIs ---

exports.getDriverRentalBookings = async (req, res) => {
    try {
        const bookings = await RentalBooking.find({ driver: req.user.id })
            .populate("user", "name phone")
            .populate("carCategory", "name")
            .populate("rentalPackage")
            .sort({ createdAt: -1 });
        res.json({ success: true, bookings });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.driverCancelRentalBooking = async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const driverId = req.user.id;

        const booking = await RentalBooking.findById(id).populate("user").populate("rentalPackage");
        if (!booking) {
            return res.status(404).json({ success: false, message: "Rental booking not found" });
        }

        // Check if assigned to this driver
        if (!booking.driver || booking.driver.toString() !== driverId.toString()) {
            return res.status(403).json({ success: false, message: "Unauthorized: This rental booking is not assigned to you" });
        }

        // Cannot cancel if already started or completed or cancelled
        if (booking.status !== "Accepted" && booking.status !== "Arrived") {
            return res.status(400).json({
                success: false,
                message: `You cannot cancel this rental booking because it is already ${booking.status}`
            });
        }

        // 1. Update Booking
        booking.status = "Cancelled";
        booking.cancelReason = reason || "Driver cancelled the rental ride";
        booking.cancelledBy = "Driver";
        await booking.save();

        // 2. Free the Driver
        const Driver = require("../models/Driver");
        const driver = await Driver.findByIdAndUpdate(driverId, {
            isAvailable: true,
            currentRideType: null
        }, { new: true });

        // 3. Notify User via Socket & FCM
        if (booking.user) {
            const userId = booking.user._id ? booking.user._id.toString() : booking.user.toString();
            try {
                const io = require("../socket/socket").getIO();
                io.to(userId).emit("booking_update", {
                    bookingId: booking._id,
                    status: "Cancelled",
                    message: "Driver has cancelled your rental ride."
                });
                io.to(userId).emit("rental_cancelled_by_driver", {
                    bookingId: booking._id,
                    reason: booking.cancelReason
                });
            } catch (socketErr) {
                console.error("Socket error on driver cancel rental:", socketErr.message);
            }

            if (booking.user.fcmToken) {
                try {
                    const { sendPushNotification } = require("../utils/fcmNotification");
                    await sendPushNotification(booking.user.fcmToken, {
                        title: "🚨 Rental Ride Cancelled by Driver",
                        body: `Driver ${driver?.name || ''} had to cancel your rental trip: ${booking.cancelReason}`,
                        data: {
                            type: "RENTAL_CANCELLED_BY_DRIVER",
                            bookingId: booking._id.toString()
                        }
                    });
                } catch (fcmErr) {
                    console.error("FCM error on driver cancel rental:", fcmErr.message);
                }
            }
        }

        // 4. Real-time Status Update to Admin Panel
        try {
            const io = require("../socket/socket").getIO();
            const activityStatus = driver?.isOnline ? "Idle" : "Offline";
            io.to('admin_room').emit("driver_location_update", {
                driverId: driverId.toString(),
                status: activityStatus,
                latitude: driver?.currentLocation?.latitude,
                longitude: driver?.currentLocation?.longitude,
                heading: driver?.currentHeading || 0
            });
        } catch (err) {}

        res.json({
            success: true,
            message: "Rental booking cancelled successfully by driver",
            booking
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Very simplified flow: driver accepts -> starts -> ends

exports.acceptRentalBooking = async (req, res) => {
    try {
        const { id } = req.params;
        const booking = await RentalBooking.findById(id);

        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        if (booking.status !== "Pending") {
            return res.status(400).json({ success: false, message: "Booking is no longer available" });
        }

        const Driver = require("../models/Driver");
        const assignedDriver = await Driver.findByIdAndUpdate(req.user.id, {
            isAvailable: false,
            currentRideType: "Rental"
        }, { new: true });

        booking.driver = req.user.id;
        booking.status = "Accepted";

        // Store initial driver GPS location on booking
        if (assignedDriver && assignedDriver.currentLocation && assignedDriver.currentLocation.latitude) {
            booking.driverLocation = {
                latitude: assignedDriver.currentLocation.latitude,
                longitude: assignedDriver.currentLocation.longitude,
                heading: assignedDriver.currentHeading || 0,
                lastUpdated: new Date()
            };
        }
        await booking.save();

        // Notify other drivers to remove it from their screen
        try {
            const io = require("../socket/socket").getIO();
            io.emit("rental_request_accepted", { bookingId: booking._id, driverId: req.user.id.toString() });
        } catch (socketErr) {
            console.error("Socket error on rental accept:", socketErr);
        }

        const populatedBooking = await RentalBooking.findById(id)
            .populate("user", "name phone")
            .populate("carCategory", "name image")
            .populate("rentalPackage")
            .populate("driver", "name phone image currentLocation currentHeading carDetails rating");

        // === NOTIFY USER VIA SOCKET & FCM ===
        if (populatedBooking.user) {
            try {
                // Socket Notification
                const io = require("../socket/socket").getIO();
                io.to(populatedBooking.user._id.toString()).emit("booking_update", {
                    bookingId: populatedBooking._id,
                    status: "Accepted",
                    driver: populatedBooking.driver,
                    driverLocation: populatedBooking.driverLocation || {
                        latitude: populatedBooking.driver?.currentLocation?.latitude,
                        longitude: populatedBooking.driver?.currentLocation?.longitude,
                        heading: populatedBooking.driver?.currentHeading || 0
                    }
                });

                // FCM Notification
                const User = require("../models/User");
                const rider = await User.findById(populatedBooking.user._id);
                if (rider && rider.fcmToken) {
                    const { sendPushNotification } = require("../utils/fcmNotification");
                    await sendPushNotification(rider.fcmToken, {
                        title: "🚖 Rental Ride Accepted!",
                        body: `Driver ${populatedBooking.driver?.name || ''} is on the way to pick you up.`,
                        data: {
                            type: "ride_accepted",
                            bookingId: populatedBooking._id.toString()
                        }
                    });
                }
            } catch (err) {
                console.error("Socket/FCM Error on rental accept:", err.message);
            }
        }

        res.json({ success: true, message: "Rental Trip Accepted", booking: populatedBooking });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.startRentalRide = async (req, res) => {
    try {
        const { bookingId, otp } = req.body;
        const booking = await RentalBooking.findById(bookingId);

        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        if (booking.driver.toString() !== req.user.id.toString()) {
            return res.status(403).json({ success: false, message: "Unauthorized driver" });
        }

        if (booking.status === "Cancelled") {
            return res.status(400).json({ success: false, message: "This booking was cancelled by the user." });
        }
        if (booking.status === "Completed") {
            return res.status(400).json({ success: false, message: "This booking is already completed." });
        }
        if (booking.status === "Started") {
            return res.status(400).json({ success: false, message: "This booking is already started." });
        }
        if (booking.status !== "Accepted" && booking.status !== "Arrived") {
            return res.status(400).json({ success: false, message: `Cannot start ride. Current status is ${booking.status}` });
        }

        if (booking.otp !== otp) {
            return res.status(400).json({ success: false, message: "Invalid OTP" });
        }

        booking.status = "Started";
        booking.startTime = new Date();
        await booking.save();

        const populatedBooking = await RentalBooking.findById(bookingId)
            .populate("user", "name phone")
            .populate("carCategory", "name image")
            .populate("rentalPackage")
            .populate("driver", "name phone image currentLocation currentHeading carDetails rating");

        // === NOTIFY USER VIA SOCKET & FCM ===
        if (populatedBooking.user) {
            try {
                const io = require("../socket/socket").getIO();
                io.to(populatedBooking.user._id.toString()).emit("booking_update", {
                    bookingId: populatedBooking._id,
                    status: "Started",
                    driver: populatedBooking.driver,
                    driverLocation: populatedBooking.driverLocation || {
                        latitude: populatedBooking.driver?.currentLocation?.latitude,
                        longitude: populatedBooking.driver?.currentLocation?.longitude,
                        heading: populatedBooking.driver?.currentHeading || 0
                    }
                });

                const User = require("../models/User");
                const rider = await User.findById(populatedBooking.user._id);
                if (rider && rider.fcmToken) {
                    const { sendPushNotification } = require("../utils/fcmNotification");
                    await sendPushNotification(rider.fcmToken, {
                        title: "🚕 Rental Trip Started!",
                        body: `Your rental trip has begun.`,
                        data: {
                            type: "TRIP_ONGOING",
                            bookingId: populatedBooking._id.toString()
                        }
                    });
                }
            } catch (err) {
                console.error("Socket/FCM Error on rental start:", err.message);
            }
        }

        res.json({ success: true, message: "Rental Ride Started", booking: populatedBooking });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.endRentalTrip = async (req, res) => {
    try {
        const { bookingId, totalDistanceTravelled, paymentMethod } = req.body; // Driver submits distance and payment method

        const booking = await RentalBooking.findById(bookingId).populate("rentalPackage").populate("user");
        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        if (booking.status === "Completed") {
            return res.status(400).json({ success: false, message: "Ride is already completed" });
        }
        if (booking.status !== "Started") {
            return res.status(400).json({ success: false, message: "Ride is not started yet" });
        }

        const endTime = new Date();
        const startTime = booking.startTime || endTime;
        const totalMinutes = Math.floor((endTime - startTime) / 60000);
        
        const pkg = booking.rentalPackage;
        let extraKmFare = 0;
        let extraTimeFare = 0;

        if (totalDistanceTravelled > pkg.baseDistance) {
            extraKmFare = (totalDistanceTravelled - pkg.baseDistance) * pkg.extraKmPrice;
        }

        const baseMinutes = pkg.hours * 60;
        if (totalMinutes > baseMinutes) {
            extraTimeFare = (totalMinutes - baseMinutes) * pkg.extraMinutePrice;
        }

        const AppSetting = require("../models/AppSetting");
        const Driver = require("../models/Driver");
        const Transaction = require("../models/Transaction"); // Assuming Transaction model exists

        const settings = await AppSetting.findOne() || { rentalCommissionPercentage: 10 };
        const commissionPercentage = settings.rentalCommissionPercentage || 10;
        
        const totalFare = pkg.basePrice + extraKmFare + extraTimeFare;
        const adminCommission = (totalFare * commissionPercentage) / 100;

        const Admin = require("../models/Admin");
        const { RazorpayHandler } = require("../utils/RazorpayHandler");
        const razorpayHandler = RazorpayHandler.getInstance();

        if (paymentMethod === 'Online') {
            const source = (req.body && req.body.source) ? req.body.source : 'app';
            const protocol = req.get('host').includes('localhost') ? 'http' : 'https';
            const return_url = `${protocol}://${req.get('host')}/api/rental/verify-payment-callback?bookingId=${booking._id}&source=${source}`;

            // Do NOT complete yet, just generate link and return
            // Razorpay limit for reference_id is 40 chars. 'r_' + 6 chars of ID + '_' + 13 chars of timestamp = 22 chars.
            const sessionResponse = await razorpayHandler.orderSession({
                amount: totalFare,
                order_id: `r_${booking._id.toString().slice(-6)}_${Date.now()}`, 
                customer_phone: booking.user?.phone || "+919999999999",
                return_url: return_url
            });
            
            // Save fare details, paymentLinkId and paymentUrl for later completion
            booking.fareDetails.extraKmFare = extraKmFare;
            booking.fareDetails.extraTimeFare = extraTimeFare;
            booking.fareDetails.totalFare = totalFare;
            booking.fareDetails.adminCommission = adminCommission;
            booking.totalDistanceTravelled = totalDistanceTravelled;
            booking.paymentMethod = 'Online';
            booking.paymentLinkId = sessionResponse.id;
            booking.paymentUrl = sessionResponse.payment_links.web;
            await booking.save();

            // === ADDED: Notify User via Socket for Payment Request ===
            if (booking.user) {
                try {
                    const io = require("../socket/socket").getIO();
                    const userId = booking.user._id || booking.user;
                    io.to(userId.toString()).emit("booking_update", {
                        bookingId: booking._id,
                        status: "Payment_Requested",
                        paymentMethod: "Online",
                        finalFare: totalFare,
                        paymentLinks: { web: sessionResponse.payment_links.web }
                    });
                } catch (err) {
                    console.error("Socket Error on rental payment request:", err.message);
                }
            }
            // =========================================================

            console.log("🚕 [endRentalTrip] Online payment link generated successfully for booking:", booking._id, "Total Fare: ₹" + totalFare, "URL:", sessionResponse.payment_links.web);

            return res.json({ 
                success: true, 
                message: "Please complete payment", 
                requirePayment: true,
                paymentUrl: sessionResponse.payment_links.web,
                finalFare: totalFare
            });
        }

        // Cash flow: Complete immediately
        booking.status = "Completed";
        booking.endTime = endTime;
        booking.totalDistanceTravelled = totalDistanceTravelled;
        booking.fareDetails.extraKmFare = extraKmFare;
        booking.fareDetails.extraTimeFare = extraTimeFare;
        booking.fareDetails.totalFare = totalFare;
        booking.fareDetails.adminCommission = adminCommission;
        booking.paymentMethod = 'Cash';

        await booking.save();

        // Update Driver's, Fleet's & Admin's Wallet and create Transactions
        if (booking.driver) {
            const driver = await Driver.findById(booking.driver);
            const admin = await Admin.findOne();
            if (driver) {
                driver.isAvailable = true;
                driver.currentRideType = null;
                driver.totalEarnings = (driver.totalEarnings || 0) + (totalFare - adminCommission);

                const isFleetDriver = driver.createdByModel === "Fleet" && driver.createdBy;
                let fleet = null;
                if (isFleetDriver) {
                    const Fleet = require("../models/Fleet");
                    fleet = await Fleet.findById(driver.createdBy);
                }

                if (isFleetDriver && fleet) {
                    // Fleet Owner's wallet is debited for company commission debt (since driver collected cash)
                    fleet.walletBalance = (fleet.walletBalance || 0) - adminCommission;
                    fleet.totalEarnings = (fleet.totalEarnings || 0) + (totalFare - adminCommission);
                    await fleet.save();

                    await Transaction.create({
                        user: fleet._id,
                        userModel: 'Fleet',
                        amount: adminCommission,
                        type: 'Debit',
                        category: 'Commission',
                        status: 'Completed',
                        relatedBooking: booking._id,
                        description: `Commission debt for Fleet Driver ${driver.name} (Rental Trip #${booking.bookingId || booking._id})`
                    });

                    // Driver gets transaction record for history, but walletBalance is NOT charged to avoid double-charging
                    await Transaction.create({
                        user: driver._id,
                        userModel: 'Driver',
                        amount: adminCommission,
                        type: 'Debit',
                        category: 'Commission',
                        status: 'Completed',
                        relatedBooking: booking._id,
                        description: `Commission debt (Managed by Fleet Owner ${fleet.name}) for Rental Trip #${booking.bookingId || booking._id}`
                    });
                } else {
                    // Independent Driver pays commission from their own wallet
                    driver.walletBalance = (driver.walletBalance || 0) - adminCommission;
                    await Transaction.create({
                        user: driver._id,
                        userModel: 'Driver',
                        amount: adminCommission,
                        type: 'Debit',
                        category: 'Commission',
                        status: 'Completed',
                        relatedBooking: booking._id,
                        description: `Commission deducted for Rental Trip #${booking.bookingId || booking._id} (Cash collected)`
                    });
                }

                if (admin) {
                    admin.walletBalance = (admin.walletBalance || 0) + adminCommission;
                    admin.totalEarnings = (admin.totalEarnings || 0) + adminCommission;
                    await admin.save();
                    await Transaction.create({
                        user: admin._id,
                        userModel: 'Admin',
                        amount: adminCommission,
                        type: 'Credit',
                        category: 'Commission',
                        status: 'Completed',
                        relatedBooking: booking._id,
                        description: `Admin commission from Rental Trip #${booking.bookingId || booking._id}`
                    });
                }
                await driver.save();

                // 🏆 INCENTIVE PROCESSING for Rental Booking
                try {
                    const incentiveController = require("./incentiveController");
                    await incentiveController.processIncentiveForDriver(driver._id, 'Rental', booking._id);
                } catch (incErr) {
                    console.error("Error evaluating incentive for Rental:", incErr);
                }
            }
        }

        // === NOTIFY DRIVER VIA SOCKET ===
        if (booking.driver) {
            try {
                const io = require("../socket/socket").getIO();
                io.to(booking.driver.toString()).emit("rental_payment_verified", {
                    bookingId: booking._id,
                    status: "Completed",
                    finalFare: booking.fareDetails.totalFare,
                    paymentMethod: booking.paymentMethod || "Cash"
                });
            } catch (err) {
                console.error("Socket error on rental payment driver notify:", err.message);
            }
        }

        // === ADDED: Notify User via Socket & FCM for Completion ===
        if (booking.user) {
            try {
                const io = require("../socket/socket").getIO();
                const userId = booking.user._id || booking.user;
                io.to(userId.toString()).emit("booking_update", {
                    bookingId: booking._id,
                    status: "Completed",
                    finalFare: totalFare,
                    paymentMethod: "Cash"
                });

                const User = require("../models/User");
                const rider = await User.findById(userId);
                if (rider && rider.fcmToken) {
                    const { sendPushNotification } = require("../utils/fcmNotification");
                    await sendPushNotification(rider.fcmToken, {
                        title: "🏁 Rental Trip Completed!",
                        body: `Hope you had a great ride! Total Fare: ₹${totalFare}.`,
                        data: {
                            type: "TRIP_COMPLETED",
                            bookingId: booking._id.toString()
                        }
                    });
                }
            } catch (err) {
                console.error("Socket/FCM Error on rental end (Cash):", err.message);
            }
        }
        // ==========================================================

        res.json({ success: true, message: "Rental Trip Completed", booking });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

async function finalizeRentalOnlinePayment(booking) {
    if (booking.status === "Completed") return booking;

    booking.status = "Completed";
    booking.paymentStatus = "Completed";
    booking.endTime = booking.endTime || new Date();
    await booking.save();

    const Admin = require("../models/Admin");
    const Driver = require("../models/Driver");
    const Transaction = require("../models/Transaction");
    
    const driver = await Driver.findById(booking.driver);
    const admin = await Admin.findOne();
    
    const adminCommission = booking.fareDetails.adminCommission || 0;
    const totalFare = booking.fareDetails.totalFare || 0;
    
    if (driver) {
        const driverCut = totalFare - adminCommission;
        driver.isAvailable = true;
        driver.currentRideType = null;
        driver.totalEarnings = (driver.totalEarnings || 0) + driverCut;

        const isFleetDriver = driver.createdByModel === "Fleet" && driver.createdBy;
        let fleet = null;
        if (isFleetDriver) {
            const Fleet = require("../models/Fleet");
            fleet = await Fleet.findById(driver.createdBy);
        }

        if (isFleetDriver && fleet) {
            fleet.walletBalance = (fleet.walletBalance || 0) + driverCut;
            fleet.totalEarnings = (fleet.totalEarnings || 0) + driverCut;
            await fleet.save();

            await Transaction.create({
                user: fleet._id,
                userModel: 'Fleet',
                amount: driverCut,
                type: 'Credit',
                category: 'Ride Earning',
                status: 'Completed',
                relatedBooking: booking._id,
                description: `Earnings from Fleet Driver ${driver.name} (Rental Trip #${booking.bookingId || booking._id})`
            });

            await Transaction.create({
                user: driver._id,
                userModel: 'Driver',
                amount: driverCut,
                type: 'Credit',
                category: 'Ride Earning',
                status: 'Completed',
                relatedBooking: booking._id,
                description: `Ride Earnings (Credited to Fleet Owner ${fleet.name}) for Rental Trip #${booking.bookingId || booking._id}`
            });
        } else {
            driver.walletBalance = (driver.walletBalance || 0) + driverCut;
            await Transaction.create({
                user: driver._id,
                userModel: 'Driver',
                amount: driverCut,
                type: 'Credit',
                category: 'Ride Earning',
                status: 'Completed',
                relatedBooking: booking._id,
                description: `Earnings for Rental Trip #${booking.bookingId || booking._id} (Paid Online)`
            });
        }

        if (admin) {
            admin.walletBalance = (admin.walletBalance || 0) + adminCommission;
            admin.totalEarnings = (admin.totalEarnings || 0) + adminCommission;
            await admin.save();
            await Transaction.create({
                user: admin._id,
                userModel: 'Admin',
                amount: adminCommission,
                type: 'Credit',
                category: 'Commission',
                status: 'Completed',
                relatedBooking: booking._id,
                description: `Admin commission from Rental Trip #${booking.bookingId || booking._id} (Online)`
            });
        }
        await driver.save();

        try {
            const incentiveController = require("./incentiveController");
            await incentiveController.processIncentiveForDriver(driver._id, 'Rental', booking._id);
        } catch (incErr) {
            console.error("Error evaluating incentive for Rental (Online):", incErr);
        }
    }

    if (booking.driver) {
        try {
            const io = require("../socket/socket").getIO();
            io.to(booking.driver.toString()).emit("rental_payment_verified", {
                bookingId: booking._id,
                status: "Completed",
                finalFare: booking.fareDetails.totalFare,
                paymentMethod: booking.paymentMethod || "Online"
            });
        } catch (err) {
            console.error("Socket error on rental payment driver notify:", err.message);
        }
    }

    if (booking.user) {
        try {
            const io = require("../socket/socket").getIO();
            const userId = booking.user._id || booking.user;
            io.to(userId.toString()).emit("booking_update", {
                bookingId: booking._id,
                status: "Completed",
                finalFare: booking.fareDetails.totalFare,
                paymentMethod: "Online"
            });

            const User = require("../models/User");
            const rider = await User.findById(userId);
            if (rider && rider.fcmToken) {
                const { sendPushNotification } = require("../utils/fcmNotification");
                await sendPushNotification(rider.fcmToken, {
                    title: "🏁 Rental Trip Completed!",
                    body: `Payment verified. Hope you had a great ride!`,
                    data: {
                        type: "TRIP_COMPLETED",
                        bookingId: booking._id.toString()
                    }
                });
            }
        } catch (err) {
            console.error("Socket/FCM Error on rental verify payment:", err.message);
        }
    }

    return booking;
}

exports.verifyRentalPayment = async (req, res) => {
    try {
        const { bookingId, razorpay_payment_id, razorpay_payment_link_id, razorpay_payment_link_reference_id, razorpay_payment_link_status, razorpay_signature } = req.body;
        
        console.log("🚕 [verifyRentalPayment] Verification request for booking:", bookingId, "data:", req.body);

        const booking = await RentalBooking.findById(bookingId).populate("rentalPackage");
        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        if (booking.status === "Completed") {
            return res.json({ success: true, message: "Already completed", booking });
        }

        const { RazorpayHandler } = require("../utils/RazorpayHandler");
        const razorpayHandler = RazorpayHandler.getInstance();
        
        let isValid = false;

        // 1. Try validating Razorpay signature if provided
        if (razorpay_payment_id && razorpay_signature) {
            try {
                isValid = razorpayHandler.validateSignature(
                    razorpay_payment_id, 
                    razorpay_payment_link_id, 
                    razorpay_payment_link_reference_id, 
                    razorpay_payment_link_status, 
                    razorpay_signature
                );
            } catch (sigErr) {
                console.error("Signature validation error:", sigErr.message);
            }
        }

        // 2. Direct Razorpay API verification fallback
        if (!isValid) {
            const linkId = razorpay_payment_link_id || booking.paymentLinkId;
            if (linkId) {
                try {
                    const plink = await razorpayHandler.razorpay.paymentLink.fetch(linkId);
                    if (plink && (plink.status === "paid" || plink.amount_paid >= plink.amount)) {
                        isValid = true;
                        console.log("✅ [verifyRentalPayment] Verified directly via Razorpay Payment Link API:", linkId);
                    }
                } catch (linkErr) {
                    console.error("Payment link fetch error:", linkErr.message);
                }
            } else if (razorpay_payment_id) {
                try {
                    const payment = await razorpayHandler.razorpay.payments.fetch(razorpay_payment_id);
                    if (payment && (payment.status === "captured" || payment.status === "authorized")) {
                        isValid = true;
                        console.log("✅ [verifyRentalPayment] Verified directly via Razorpay Payments API:", razorpay_payment_id);
                    }
                } catch (payErr) {
                    console.error("Payment fetch error:", payErr.message);
                }
            }
        }

        if (!isValid) {
            return res.status(400).json({ success: false, message: "Payment verification failed. Payment not confirmed." });
        }

        await finalizeRentalOnlinePayment(booking);
        console.log("🎉 [verifyRentalPayment] Booking finalized & marked Completed in MongoDB:", booking._id);

        res.json({ success: true, message: "Payment verified and Trip Completed Successfully", booking });
    } catch (error) {
        console.error("❌ [verifyRentalPayment Error]:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.verifyRentalPaymentCallback = async (req, res) => {
    try {
        const { bookingId, source, razorpay_payment_id, razorpay_payment_link_id, razorpay_payment_link_reference_id, razorpay_payment_link_status, razorpay_signature } = req.query;
        
        const booking = await RentalBooking.findById(bookingId).populate("rentalPackage");
        if (!booking) return res.status(404).send("Booking not found");

        if (booking.status === "Completed") {
            if (source === 'app') {
                return res.redirect(`kwikcab://payment-success?booking_id=${booking._id}&status=success`);
            }
            return res.send(`
                <!DOCTYPE html>
                <html>
                <head>
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Payment Successful</title>
                    <style>
                        body { background: #0D0D14; color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; text-align: center; }
                        .card { background: #161622; border: 1px solid #282838; border-radius: 24px; padding: 36px 24px; max-width: 380px; width: 100%; box-shadow: 0 10px 40px rgba(0,0,0,0.5); }
                        .check-icon { width: 72px; height: 72px; background: rgba(34, 197, 94, 0.15); border: 2px solid #22C55E; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px; font-size: 36px; color: #22C55E; }
                        h2 { margin: 0 0 10px; font-size: 22px; font-weight: 700; color: #fff; }
                        p { color: #A0A0B2; font-size: 14px; line-height: 1.5; margin: 0; }
                    </style>
                </head>
                <body>
                    <div class="card">
                        <div class="check-icon">✓</div>
                        <h2>Payment Verified!</h2>
                        <p>Your payment has been successfully recorded. The driver has been notified and the trip is complete. You can close this page now.</p>
                    </div>
                </body>
                </html>
            `);
        }

        const { RazorpayHandler } = require("../utils/RazorpayHandler");
        const razorpayHandler = RazorpayHandler.getInstance();

        if (razorpay_payment_id && razorpay_signature) {
            const isValid = razorpayHandler.validateSignature(
                razorpay_payment_id,
                razorpay_payment_link_id,
                razorpay_payment_link_reference_id,
                razorpay_payment_link_status,
                razorpay_signature
            );
            if (!isValid) {
                return res.status(400).send("Invalid payment signature");
            }
        }

        await finalizeRentalOnlinePayment(booking);

        if (source === 'app') {
            return res.redirect(`kwikcab://payment-success?booking_id=${booking._id}&status=success`);
        }

        return res.send(`
            <!DOCTYPE html>
            <html>
            <head>
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Payment Successful</title>
                <style>
                    body { background: #0D0D14; color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; text-align: center; }
                    .card { background: #161622; border: 1px solid #282838; border-radius: 24px; padding: 36px 24px; max-width: 380px; width: 100%; box-shadow: 0 10px 40px rgba(0,0,0,0.5); }
                    .check-icon { width: 72px; height: 72px; background: rgba(34, 197, 94, 0.15); border: 2px solid #22C55E; border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px; font-size: 36px; color: #22C55E; }
                    h2 { margin: 0 0 10px; font-size: 22px; font-weight: 700; color: #fff; }
                    p { color: #A0A0B2; font-size: 14px; line-height: 1.5; margin: 0; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div class="check-icon">✓</div>
                    <h2>Payment Successful!</h2>
                    <p>Your payment has been received and verified. The driver has been notified. You can close this screen now.</p>
                </div>
            </body>
            </html>
        `);
    } catch (error) {
        console.error("Error in verifyRentalPaymentCallback:", error);
        res.status(500).send("Server Error: " + error.message);
    }
};

exports.checkRentalPaymentStatus = async (req, res) => {
    try {
        const { bookingId } = req.params;
        const booking = await RentalBooking.findById(bookingId).populate("rentalPackage");
        if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

        if (booking.status === "Completed") {
            return res.json({ success: true, isPaid: true, status: "Completed", booking });
        }

        // Check directly with Razorpay if booking has paymentLinkId
        if (booking.paymentLinkId) {
            try {
                const { RazorpayHandler } = require("../utils/RazorpayHandler");
                const razorpayHandler = RazorpayHandler.getInstance();
                const plink = await razorpayHandler.razorpay.paymentLink.fetch(booking.paymentLinkId);
                if (plink && (plink.status === "paid" || plink.amount_paid >= plink.amount)) {
                    await finalizeRentalOnlinePayment(booking);
                    return res.json({ success: true, isPaid: true, status: "Completed", booking });
                }
            } catch (rzpErr) {
                console.error("Error checking razorpay payment link:", rzpErr.message);
            }
        }

        return res.json({ 
            success: true, 
            isPaid: false, 
            status: booking.status,
            paymentStatus: booking.paymentStatus,
            paymentUrl: booking.paymentUrl 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
