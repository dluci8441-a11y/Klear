cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.8.0"
  sha256 arm:   "9fdc4a03d5e02a5e30a85f919bae861775a77743b79eb3344d2525495ab559ed",
         intel: "52e33074e71a07fa8c25ac16285858a29690cf0e54c6e82039cc30fbeb02eb7b"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Logs/Klear",
    "~/Library/Caches/com.klear.app",
    "~/Library/WebKit/com.klear.app",
    "~/Library/Preferences/com.klear.app.plist",
    "~/Library/Saved Application State/com.klear.app.savedState",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
