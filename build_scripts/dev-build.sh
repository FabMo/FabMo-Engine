#!/bin/sh
# Builds my current dev version ... need to have branch identified right!!!

clear
echo "==> Building dev version"
cd /
echo "--> ... be at root"

# Clone first, into a side folder, so that if GitHub can't be reached the
# existing install is left alone (#942).
echo "--> Cloning current version of FabMo Engine from GitHub"
sudo rm -rf /fabmo.new
if ! sudo git clone https://github.com/fabmo/fabmo-engine /fabmo.new; then
    echo "!!! Could not clone FabMo Engine; nothing was changed."
    sudo rm -rf /fabmo.new
    exit 1
fi

echo "--> Setting Branch"
if ! (cd /fabmo.new && sudo git checkout master); then
    echo "!!! Could not check out the branch; nothing was changed."
    sudo rm -rf /fabmo.new
    exit 1
fi
echo

sudo systemctl stop fabmo
echo "--> ... Stopped fabmo service"

# Keep the previous install as .bak (replacing any older .bak) instead of
# deleting it outright.
echo "--> ... moving old Fabmo dirs to /fabmo.bak and /opt/fabmo.bak"
sudo rm -rf /fabmo.bak /opt/fabmo.bak
if [ -e /fabmo ]; then sudo mv /fabmo /fabmo.bak; fi
if [ -e /opt/fabmo ]; then sudo mv /opt/fabmo /opt/fabmo.bak; fi
sudo mv /fabmo.new /fabmo

cd /fabmo
git status
echo

# starts the 
cd pythonUtils
make -f MakeFile # installs usb status logger deamon
sudo apt-get install i2c-tools # ensures i2c serial tools are avalible
output=$(i2cdetect -y 1) 
if echo "$output" | grep -q "3c"; then # checks if display is connected
    sh run_i2c_display.sh & # Runs line in background
fi
unset $output
cd ..

echo "--> Ready for npm install"
sudo npm install
sudo npm install multer # Used for the usb fileFilesRoutes.js to serve the usb files

echo
echo "================================================="
echo "==> Seem to have done it ... "
echo "STARTING FabMo!"
echo "================================== check path! =="
echo
sudo npm run dev

