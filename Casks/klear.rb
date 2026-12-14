cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.1.0"
  sha256 arm:   "180d2ed29e46060e3d17ac634e95edf1c42df1e5cf4aa4b9f07bcda13d5b7397",
         intel: "5a118058cafb33107eebbfa175d5e174a82b983c3061df8661356c5258cad800"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Caches/Klear",
    "~/Library/Preferences/com.klear.app.plist",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
