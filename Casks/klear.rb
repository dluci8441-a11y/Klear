cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.5.0"
  sha256 arm:   "6878be4d38e55188875ab056be26a9836613a9b223d1b1f892eee05d5341d786",
         intel: "b63d0b2b9652017ed701f590082c36ba0cc2ae9f76b0ad6937453fc10e941513"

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
